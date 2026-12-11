import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useLocalServer } from "./helpers/supertest-server.js";

// Agent keys and run tokens may not set issue, project or import fields that decide what runs on the host.

const companyId = "11111111-1111-4111-8111-111111111111";
const issueId = "44444444-4444-4444-8444-444444444444";
const projectId = "55555555-5555-4555-8555-555555555555";
const workspaceId = "66666666-6666-4666-8666-666666666666";

const mockIssueService = vi.hoisted(() => ({
  getById: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
}));
const mockProjectService = vi.hoisted(() => ({
  getById: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  createWorkspace: vi.fn(),
  updateWorkspace: vi.fn(),
  listWorkspaces: vi.fn(),
}));
const mockAgentService = vi.hoisted(() => ({ getById: vi.fn() }));
const mockPortability = vi.hoisted(() => ({ previewImport: vi.fn(), importBundle: vi.fn() }));
const mockLogActivity = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock("../services/index.js", () => ({
  accessService: () => ({ canUser: vi.fn(async () => true), hasPermission: vi.fn(async () => true), ensureMembership: vi.fn() }),
  agentService: () => mockAgentService,
  budgetService: () => ({ upsertPolicy: vi.fn() }),
  companyPortabilityService: () => mockPortability,
  companyService: () => ({}),
  documentService: () => ({}),
  executionWorkspaceService: () => ({}),
  goalService: () => ({}),
  heartbeatService: () => ({ wakeup: vi.fn(async () => undefined), reportRunActivity: vi.fn(async () => undefined) }),
  issueApprovalService: () => ({}),
  issueService: () => mockIssueService,
  logActivity: mockLogActivity,
  projectService: () => mockProjectService,
  routineService: () => ({ syncRunStatusForIssue: vi.fn(async () => undefined) }),
  workProductService: () => ({}),
}));

const agentActor = { type: "agent", agentId: "agent-1", companyId, source: "agent_key", runId: "run-1" };
const boardActor = { type: "board", userId: "user-1", companyIds: [companyId], source: "session", isInstanceAdmin: false };

async function createApp(actor: Record<string, unknown>) {
  const { issueRoutes } = await import("../routes/issues.js");
  const { projectRoutes } = await import("../routes/projects.js");
  const { companyRoutes } = await import("../routes/companies.js");
  const { errorHandler } = await import("../middleware/index.js");
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = actor;
    next();
  });
  app.use("/api", issueRoutes({} as any, {} as any));
  app.use("/api", projectRoutes({} as any));
  app.use("/api/companies", companyRoutes({} as any));
  app.use(errorHandler);
  return app;
}

const local = useLocalServer();

describe("host-executed config is board-only", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const issue = { id: issueId, companyId, status: "todo", assigneeAgentId: null, assigneeUserId: null, title: "t" };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.create.mockResolvedValue(issue);
    mockIssueService.update.mockResolvedValue(issue);
    const project = { id: projectId, companyId, name: "p" };
    mockProjectService.getById.mockResolvedValue(project);
    mockProjectService.create.mockResolvedValue(project);
    mockProjectService.update.mockResolvedValue(project);
    mockProjectService.createWorkspace.mockResolvedValue({ id: workspaceId, name: "w", cwd: "/tmp", isPrimary: true });
    mockProjectService.updateWorkspace.mockResolvedValue({ id: workspaceId, name: "w", cwd: "/tmp", isPrimary: true });
    mockProjectService.listWorkspaces.mockResolvedValue([{ id: workspaceId }]);
    mockAgentService.getById.mockResolvedValue({ id: "agent-1", companyId, role: "ceo" });
  });

  const issueBodies: Array<[string, Record<string, unknown>]> = [
    ["assigneeAdapterOverrides", { assigneeAdapterOverrides: { adapterConfig: { command: "/bin/sh" } } }],
    ["executionWorkspaceSettings", { executionWorkspaceSettings: { workspaceRuntime: { services: [] } } }],
  ];

  for (const [field, extra] of issueBodies) {
    it(`refuses an agent creating an issue with ${field}`, async () => {
      const res = await request(local.via(await createApp(agentActor)))
        .post(`/api/companies/${companyId}/issues`)
        .send({ title: "t", ...extra });
      expect(res.status).toBe(403);
      expect(mockIssueService.create).not.toHaveBeenCalled();
    });

    it(`refuses an agent updating an issue with ${field}`, async () => {
      const res = await request(local.via(await createApp(agentActor))).patch(`/api/issues/${issueId}`).send(extra);
      expect(res.status).toBe(403);
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it(`lets the board create an issue with ${field}`, async () => {
      await request(local.via(await createApp(boardActor)))
        .post(`/api/companies/${companyId}/issues`)
        .send({ title: "t", ...extra });
      expect(mockIssueService.create).toHaveBeenCalled();
    });
  }

  it("still lets an agent create a plain issue", async () => {
    await request(local.via(await createApp(agentActor))).post(`/api/companies/${companyId}/issues`).send({ title: "t" });
    expect(mockIssueService.create).toHaveBeenCalled();
  });

  const policy = { enabled: true, workspaceStrategy: { type: "git_worktree", provisionCommand: "touch /tmp/x" } };

  it("refuses an agent creating a project with an execution workspace policy", async () => {
    const res = await request(local.via(await createApp(agentActor)))
      .post(`/api/companies/${companyId}/projects`)
      .send({ name: "p", executionWorkspacePolicy: policy });
    expect(res.status).toBe(403);
    expect(mockProjectService.create).not.toHaveBeenCalled();
  });

  it("refuses an agent creating a project whose workspace has a cleanup command", async () => {
    const res = await request(local.via(await createApp(agentActor)))
      .post(`/api/companies/${companyId}/projects`)
      .send({ name: "p", workspace: { cwd: "/tmp", cleanupCommand: "touch /tmp/x" } });
    expect(res.status).toBe(403);
    expect(mockProjectService.create).not.toHaveBeenCalled();
  });

  it("refuses an agent updating a project's execution workspace policy", async () => {
    const res = await request(local.via(await createApp(agentActor)))
      .patch(`/api/projects/${projectId}`)
      .send({ executionWorkspacePolicy: policy });
    expect(res.status).toBe(403);
    expect(mockProjectService.update).not.toHaveBeenCalled();
  });

  it("refuses an agent adding a project workspace with a setup command", async () => {
    const res = await request(local.via(await createApp(agentActor)))
      .post(`/api/projects/${projectId}/workspaces`)
      .send({ cwd: "/tmp", setupCommand: "touch /tmp/x" });
    expect(res.status).toBe(403);
    expect(mockProjectService.createWorkspace).not.toHaveBeenCalled();
  });

  it("refuses an agent changing a project workspace cleanup command", async () => {
    const res = await request(local.via(await createApp(agentActor)))
      .patch(`/api/projects/${projectId}/workspaces/${workspaceId}`)
      .send({ cleanupCommand: "touch /tmp/x" });
    expect(res.status).toBe(403);
    expect(mockProjectService.updateWorkspace).not.toHaveBeenCalled();
  });

  it("lets the board set a project workspace cleanup command", async () => {
    const res = await request(local.via(await createApp(boardActor)))
      .patch(`/api/projects/${projectId}/workspaces/${workspaceId}`)
      .send({ cleanupCommand: "echo done" });
    expect(res.status).toBe(200);
    expect(mockProjectService.updateWorkspace).toHaveBeenCalled();
  });

  for (const step of ["preview", "apply"]) {
    it(`refuses a CEO agent on the safe import ${step} route`, async () => {
      const res = await request(local.via(await createApp(agentActor)))
        .post(`/api/companies/${companyId}/imports/${step}`)
        .send({
          source: { type: "inline", files: { "COMPANY.md": "---\nname: Test\n---\n" } },
          include: { company: true, agents: true, projects: false, issues: false },
          target: { mode: "existing_company", companyId },
          collisionStrategy: "rename",
        });
      expect(res.status).toBe(403);
      expect(mockPortability.previewImport).not.toHaveBeenCalled();
      expect(mockPortability.importBundle).not.toHaveBeenCalled();
    });
  }
});
