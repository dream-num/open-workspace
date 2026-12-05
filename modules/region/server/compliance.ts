import type { Memberships } from "@open-workspace/server-core/memberships";
import type { ProviderPlacement } from "@open-workspace/server-core/region";
import type { Residency } from "./policy.ts";
import type { DepartmentRegionRecord, RegionRepository } from "./repository.ts";

/*
 * Organization-wide at-rest data region coverage and compliance report (BP38; ORG-BP-003).
 * Evaluates all 10 Phase 1 workspace services (Drive, Office, Mail, Calendar, Chat, Meet,
 * Groups & Directory, Audit & Exports, AI / Copilot, Sites) and any department/OU-level
 * data region assignments against the organization's residency policy.
 */

export interface CoveredServiceSpec {
  service: string;
  label: string;
  /** Module ids whose `REGION_POLICY.declareProviders(...)` entries map to this service. */
  modules: readonly string[];
}

export const PHASE1_COVERED_SERVICES: readonly CoveredServiceSpec[] = [
  { service: "drive", label: "Drive", modules: ["drive", "files"] },
  { service: "office", label: "Office", modules: ["office"] },
  { service: "mail", label: "Mail", modules: ["mail"] },
  { service: "calendar", label: "Calendar", modules: ["calendar"] },
  { service: "chat", label: "Chat", modules: ["chat"] },
  { service: "meet", label: "Meet", modules: ["meet", "rtc", "recording", "transcription", "minutes"] },
  { service: "groups", label: "Groups & Directory", modules: ["organization"] },
  { service: "audit", label: "Audit & Exports", modules: ["admin"] },
  { service: "copilot", label: "AI / Copilot", modules: ["copilot", "models", "knowledge"] },
  { service: "sites", label: "Sites", modules: ["sites"] },
];

export interface ServiceProviderCompliance {
  module: string;
  id: string;
  name: string;
  kind: string;
  region?: string;
  stores: boolean;
  processes: boolean;
  private: boolean;
  storeAllowed: boolean;
  processAllowed: boolean;
  compliant: boolean;
}

export interface ServiceComplianceRow {
  service: string;
  label: string;
  covered: boolean;
  status: "compliant" | "non_compliant" | "not_installed";
  providers: ServiceProviderCompliance[];
}

export interface DepartmentRegionView {
  departmentId: string;
  name: string;
  displayPath: string;
  parentId: string | null;
  assignedRegionId: string | null;
  effectiveRegionId: string;
  inherited: boolean;
  compliant: boolean;
  assignedAt?: string;
  note?: string;
}

export interface ComplianceReport {
  workspace: string;
  generatedAt: string;
  organizationRegion: {
    id: string;
    name: string;
    place?: string;
    home: boolean;
  };
  policy: {
    store: { limited: boolean; permitted: string[]; source: string };
    process: { limited: boolean; permitted: string[]; source: string };
    send: { limited: boolean; permitted: string[]; source: string };
  };
  summary: {
    totalServices: number;
    coveredServices: number;
    compliantServices: number;
    nonCompliantServices: number;
    departmentOverrides: number;
    status: "compliant" | "attention_needed" | "non_compliant";
  };
  services: ServiceComplianceRow[];
  departments: DepartmentRegionView[];
}

export function resolveDepartmentRegionViews(
  departments: readonly { id: string; parentId: string | null; name: string; displayPath: string }[],
  assignments: readonly DepartmentRegionRecord[],
  organizationRegion: string,
  storeAllowed: (regionId: string) => boolean,
): DepartmentRegionView[] {
  const byId = new Map(departments.map((d) => [d.id, d]));
  const assignedByDept = new Map(assignments.map((a) => [a.departmentId, a]));

  const effectiveFor = (deptId: string): { regionId: string; inherited: boolean } => {
    const direct = assignedByDept.get(deptId);
    if (direct) return { regionId: direct.region, inherited: false };
    let cursor = byId.get(deptId)?.parentId ?? null;
    const seen = new Set<string>([deptId]);
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      const ancestorAssigned = assignedByDept.get(cursor);
      if (ancestorAssigned) return { regionId: ancestorAssigned.region, inherited: true };
      cursor = byId.get(cursor)?.parentId ?? null;
    }
    return { regionId: organizationRegion, inherited: true };
  };

  return departments.map((dept) => {
    const direct = assignedByDept.get(dept.id);
    const { regionId: effectiveRegionId, inherited } = effectiveFor(dept.id);
    return {
      departmentId: dept.id,
      name: dept.name,
      displayPath: dept.displayPath,
      parentId: dept.parentId,
      assignedRegionId: direct?.region ?? null,
      effectiveRegionId,
      inherited,
      compliant: storeAllowed(effectiveRegionId),
      ...(direct ? { assignedAt: new Date(direct.assignedAt).toISOString() } : {}),
      ...(direct?.note ? { note: direct.note } : {}),
    };
  });
}

export function createComplianceReporter(options: {
  repository: RegionRepository;
  residency: Residency;
  home: string;
  memberships?: () => Memberships | undefined;
  now?: () => number;
}) {
  const { repository, residency, home, memberships } = options;
  const now = options.now ?? Date.now;

  return async function report(workspace: string): Promise<ComplianceReport> {
    const [organizationRegionId, policy, declared, deptAssignments, deptList] = await Promise.all([
      residency.regionOf(workspace),
      residency.policyOf(workspace),
      residency.providers(workspace),
      repository.departmentAssignments(workspace),
      memberships?.()?.listDepartments?.(workspace).catch(() => []) ?? Promise.resolve([]),
    ]);

    const regRecord = await repository.region(organizationRegionId);
    const regionAllowed = (line: { limited: boolean; permitted: string[] }, regionId: string | undefined) => {
      if (!line.limited) return true;
      if (!regionId) return false;
      return regionId === organizationRegionId || line.permitted.includes(regionId);
    };

    const byModule = new Map<string, { providers: ProviderPlacement[]; failed?: string }>();
    for (const entry of declared) {
      byModule.set(entry.module, { providers: entry.providers, failed: entry.failed });
    }

    const services: ServiceComplianceRow[] = PHASE1_COVERED_SERVICES.map((spec) => {
      const matchedProviders: ServiceProviderCompliance[] = [];
      let anyFailed = false;
      for (const mod of spec.modules) {
        const entry = byModule.get(mod);
        if (!entry) continue;
        if (entry.failed) anyFailed = true;
        for (const provider of entry.providers) {
          const storeAllowed = !provider.stores || regionAllowed(policy.store, provider.region);
          const processAllowed = !provider.processes || regionAllowed(policy.process, provider.region);
          matchedProviders.push({
            module: mod,
            id: provider.id,
            name: provider.name,
            kind: provider.kind,
            ...(provider.region ? { region: provider.region } : {}),
            stores: provider.stores,
            processes: provider.processes,
            private: provider.private ?? false,
            storeAllowed,
            processAllowed,
            compliant: storeAllowed && processAllowed,
          });
        }
      }
      const covered = matchedProviders.length > 0 && !anyFailed;
      const status: ServiceComplianceRow["status"] = anyFailed || matchedProviders.some((p) => !p.compliant)
        ? "non_compliant"
        : matchedProviders.length > 0
          ? "compliant"
          : "not_installed";
      return {
        service: spec.service,
        label: spec.label,
        covered,
        status,
        providers: matchedProviders,
      };
    });

    const departments = resolveDepartmentRegionViews(
      deptList,
      deptAssignments,
      organizationRegionId,
      (regionId) => regionAllowed(policy.store, regionId),
    );

    const coveredServices = services.filter((s) => s.covered).length;
    const compliantServices = services.filter((s) => s.status === "compliant").length;
    const nonCompliantServices = services.filter((s) => s.status === "non_compliant").length;
    const nonCompliantDepartments = departments.filter((d) => !d.compliant).length;
    const status: ComplianceReport["summary"]["status"] = nonCompliantServices > 0 || nonCompliantDepartments > 0
      ? "non_compliant"
      : coveredServices < services.length
        ? "attention_needed"
        : "compliant";

    return {
      workspace,
      generatedAt: new Date(now()).toISOString(),
      organizationRegion: {
        id: organizationRegionId,
        name: regRecord?.name ?? organizationRegionId,
        ...(regRecord?.place ? { place: regRecord.place } : {}),
        home: organizationRegionId === home,
      },
      policy,
      summary: {
        totalServices: services.length,
        coveredServices,
        compliantServices,
        nonCompliantServices,
        departmentOverrides: deptAssignments.length,
        status,
      },
      services,
      departments,
    };
  };
}
