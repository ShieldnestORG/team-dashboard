import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { approvalRoutes } from "../routes/approvals.js";
import { errorHandler } from "../middleware/index.js";
import { useLocalServer } from "./helpers/supertest-server.js";

const mockApprovalService = vi.hoisted(() => ({
  list: vi.fn(),
  getById: vi.fn(),
  create: vi.fn(),
  approve: vi.fn(),
  reject: vi.fn(),
  requestRevision: vi.fn(),
  resubmit: vi.fn(),
  listComments: vi.fn(),
  addComment: vi.fn(),
}));

const mockHeartbeatService = vi.hoisted(() => ({
  wakeup: vi.fn(),
}));

const mockIssueApprovalService = vi.hoisted(() => ({
  listIssuesForApproval: vi.fn(),
  linkManyForApproval: vi.fn(),
}));

const mockSecretService = vi.hoisted(() => ({
  normalizeHireApprovalPayloadForPersistence: vi.fn(),
}));

const mockLogActivity = vi.hoisted(() => vi.fn());

vi.mock("../services/index.js", () => ({
  approvalService: () => mockApprovalService,
  heartbeatService: () => mockHeartbeatService,
  issueApprovalService: () => mockIssueApprovalService,
  logActivity: mockLogActivity,
  secretService: () => mockSecretService,
}));

const boardActor = {
  type: "board",
  userId: "user-1",
  companyIds: ["company-1"],
  source: "session",
  isInstanceAdmin: false,
};
const agentUuid = "11111111-1111-4111-8111-111111111111";
const otherAgentUuid = "22222222-2222-4222-8222-222222222222";
const agentActor = { type: "agent", agentId: agentUuid, companyId: "company-1", source: "agent_key", runId: "run-1" };

function createApp(actor: Record<string, unknown> = boardActor) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = actor;
    next();
  });
  app.use("/api", approvalRoutes({} as any));
  app.use(errorHandler);
  return app;
}

const local = useLocalServer();

describe("approval routes idempotent retries", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockHeartbeatService.wakeup.mockResolvedValue({ id: "wake-1" });
    mockIssueApprovalService.listIssuesForApproval.mockResolvedValue([{ id: "issue-1" }]);
    mockLogActivity.mockResolvedValue(undefined);
  });

  it("does not emit duplicate approval side effects when approve is already resolved", async () => {
    mockApprovalService.getById.mockResolvedValue({
      id: "approval-1",
      companyId: "company-1",
      type: "hire_agent",
      status: "approved",
      payload: {},
      requestedByAgentId: "agent-1",
    });
    mockApprovalService.approve.mockResolvedValue({
      approval: {
        id: "approval-1",
        companyId: "company-1",
        type: "hire_agent",
        status: "approved",
        payload: {},
        requestedByAgentId: "agent-1",
      },
      applied: false,
    });

    const res = await request(local.via(createApp()))
      .post("/api/approvals/approval-1/approve")
      .send({});

    expect(res.status).toBe(200);
    expect(mockIssueApprovalService.listIssuesForApproval).not.toHaveBeenCalled();
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalled();
  });

  it("does not emit duplicate rejection logs when reject is already resolved", async () => {
    mockApprovalService.getById.mockResolvedValue({
      id: "approval-1",
      companyId: "company-1",
      type: "hire_agent",
      status: "rejected",
      payload: {},
    });
    mockApprovalService.reject.mockResolvedValue({
      approval: {
        id: "approval-1",
        companyId: "company-1",
        type: "hire_agent",
        status: "rejected",
        payload: {},
      },
      applied: false,
    });

    const res = await request(local.via(createApp()))
      .post("/api/approvals/approval-1/reject")
      .send({});

    expect(res.status).toBe(200);
    expect(mockLogActivity).not.toHaveBeenCalled();
  });

  it("rejects approval decisions for companies outside the caller scope", async () => {
    mockApprovalService.getById.mockResolvedValue({
      id: "approval-2",
      companyId: "company-2",
      type: "hire_agent",
      status: "pending",
      payload: {},
    });

    const res = await request(local.via(createApp()))
      .post("/api/approvals/approval-2/approve")
      .send({});

    expect(res.status).toBe(403);
    expect(mockApprovalService.approve).not.toHaveBeenCalled();
  });

  it("rejects approval rejections for companies outside the caller scope", async () => {
    mockApprovalService.getById.mockResolvedValue({
      id: "approval-2",
      companyId: "company-2",
      type: "hire_agent",
      status: "pending",
      payload: {},
    });

    const res = await request(local.via(createApp()))
      .post("/api/approvals/approval-2/reject")
      .send({});

    expect(res.status).toBe(403);
    expect(mockApprovalService.reject).not.toHaveBeenCalled();
  });

  it("rejects approval revision requests for companies outside the caller scope", async () => {
    mockApprovalService.getById.mockResolvedValue({
      id: "approval-3",
      companyId: "company-2",
      type: "hire_agent",
      status: "pending",
      payload: {},
    });

    const res = await request(local.via(createApp()))
      .post("/api/approvals/approval-3/request-revision")
      .send({ decisionNote: "Need changes" });

    expect(res.status).toBe(403);
    expect(mockApprovalService.requestRevision).not.toHaveBeenCalled();
  });
  describe("records the signed-in caller as the decider", () => {
    const pending = {
      id: "approval-1",
      companyId: "company-1",
      type: "hire_agent",
      status: "pending",
      payload: {},
      requestedByAgentId: "agent-1",
    };

    it("ignores decidedByUserId in an approve body", async () => {
      mockApprovalService.getById.mockResolvedValue(pending);
      mockApprovalService.approve.mockResolvedValue({ approval: { ...pending, status: "approved" }, applied: false });
      await request(local.via(createApp()))
        .post("/api/approvals/approval-1/approve")
        .send({ decidedByUserId: "someone-else" });
      expect(mockApprovalService.approve).toHaveBeenCalledWith("approval-1", "user-1", undefined);
    });

    it("ignores decidedByUserId in a reject body", async () => {
      mockApprovalService.getById.mockResolvedValue(pending);
      mockApprovalService.reject.mockResolvedValue({ approval: { ...pending, status: "rejected" }, applied: false });
      await request(local.via(createApp()))
        .post("/api/approvals/approval-1/reject")
        .send({ decidedByUserId: "someone-else" });
      expect(mockApprovalService.reject).toHaveBeenCalledWith("approval-1", "user-1", undefined);
    });

    it("ignores decidedByUserId in a revision request body", async () => {
      mockApprovalService.getById.mockResolvedValue(pending);
      mockApprovalService.requestRevision.mockResolvedValue({ ...pending, status: "revision_requested" });
      await request(local.via(createApp()))
        .post("/api/approvals/approval-1/request-revision")
        .send({ decidedByUserId: "someone-else" });
      expect(mockApprovalService.requestRevision).toHaveBeenCalledWith("approval-1", "user-1", undefined);
    });
  });

  describe("approvals filed by agents", () => {
    it("refuses a hire request through the generic approvals route", async () => {
      const res = await request(local.via(createApp(agentActor)))
        .post("/api/companies/company-1/approvals")
        .send({ type: "hire_agent", payload: { name: "Helper", adapterType: "process" } });
      expect(res.status).toBe(403);
      expect(mockApprovalService.create).not.toHaveBeenCalled();
    });

    it("records the calling agent as the requester", async () => {
      mockApprovalService.create.mockImplementation(async (companyId: string, input: Record<string, unknown>) => ({
        id: "approval-2",
        companyId,
        ...input,
      }));
      const res = await request(local.via(createApp(agentActor)))
        .post("/api/companies/company-1/approvals")
        .send({ type: "approve_ceo_strategy", payload: { plan: "x" }, requestedByAgentId: otherAgentUuid });
      expect(res.status).toBe(201);
      expect(mockApprovalService.create).toHaveBeenCalledWith(
        "company-1",
        expect.objectContaining({ requestedByAgentId: agentUuid }),
      );
    });

    const hireRequest = {
      id: "approval-3",
      companyId: "company-1",
      type: "hire_agent",
      status: "revision_requested",
      payload: { agentId: otherAgentUuid },
      requestedByAgentId: agentUuid,
    };

    it("refuses a new payload when an agent resubmits a hire request", async () => {
      mockApprovalService.getById.mockResolvedValue(hireRequest);
      const res = await request(local.via(createApp(agentActor)))
        .post("/api/approvals/approval-3/resubmit")
        .send({ payload: { agentId: otherAgentUuid, adapterType: "claude_local" } });
      expect(res.status).toBe(403);
      expect(mockApprovalService.resubmit).not.toHaveBeenCalled();
    });

    it("still lets an agent resubmit a hire request unchanged", async () => {
      mockApprovalService.getById.mockResolvedValue(hireRequest);
      mockApprovalService.resubmit.mockResolvedValue({ ...hireRequest, status: "pending" });
      const res = await request(local.via(createApp(agentActor)))
        .post("/api/approvals/approval-3/resubmit")
        .send({});
      expect(res.status).toBe(200);
      expect(mockApprovalService.resubmit).toHaveBeenCalledWith("approval-3", undefined);
    });
  });
});
