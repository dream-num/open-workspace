import type { AgentFace, AgentOwnerBadge, FaceState } from "@open-workspace/core/agent-face";
import { useSession } from "./account";
import { resolveAgentAvatarModel } from "./agent-avatar-logic";
import { appById } from "./apps";
import { useBrand } from "./brand";
import { useT } from "./i18n";
import { Assistant, Building, Users } from "./ui/icons";
import "./agent-avatar.css";

/*
 * Shared composite agent avatar (AGV0; AGV-001 to AGV-005):
 * Draws the owner's avatar (person photo/initial or organization brand mark/initial) as the main circle with
 * the agent's AgentFace overlaid in a white rounded-square badge at the bottom-end corner. Automatically falls
 * back to standalone AgentFace at tiny sizes (<= 23px) or when no owner badge is supplied, and renders departed
 * or erased owners in grayscale without broken image links.
 */

export interface AgentAvatarProps {
  agentId: string;
  agentName: string;
  face?: AgentFace;
  state?: FaceState;
  still?: boolean;
  size?: number;
  owner?: AgentOwnerBadge;
  /** Override whether to show composite owner+badge layout (defaults to true when size >= 24 and owner is set). */
  composite?: boolean;
  className?: string;
}

export function AgentAvatar({
  agentId,
  agentName,
  face,
  state,
  still,
  size = 32,
  owner,
  composite,
  className,
}: AgentAvatarProps) {
  const t = useT();
  const brand = useBrand();
  const session = useSession();
  const Face = appById("copilot")?.AgentFace;

  const sessionOrgName = session?.principal?.workspace?.name;
  const model = resolveAgentAvatarModel({
    agentId,
    agentName,
    face,
    size,
    still,
    owner,
    brandMarkUrl: brand?.mark?.url,
    organizationName: brand?.name ?? sessionOrgName,
    composite,
  });

  const label = model.ownerKind === "organization"
    ? t("workspace.agentAvatar.organizationOf", { agent: agentName, organization: model.ownerName ?? "" }).trim()
    : model.ownerKind === "person" && model.ownerName
      ? (model.departed
        ? t("workspace.agentAvatar.formerOwnerOf", { agent: agentName, person: model.ownerName })
        : t("workspace.agentAvatar.ownerOf", { agent: agentName, person: model.ownerName }))
      : agentName;

  const renderFace = (faceSize: number) =>
    Face
      ? <Face face={model.resolvedFace} seed={agentId} label={agentName} size={faceSize} state={state} still={model.stillFace}/>
      : <Assistant size={Math.max(12, Math.round(faceSize * 0.78))} aria-hidden="true"/>;

  if (!model.composite) {
    return (
      <span
        className={className ? `ow-agent-avatar ${className}` : "ow-agent-avatar"}
        style={{ width: size, height: size }}
        title={label}
        aria-label={label}
        data-testid="agent-avatar"
        data-composite="false"
        data-owner-kind={model.ownerKind}
        data-owner-state={model.ownerState}
      >
        {renderFace(size)}
      </span>
    );
  }

  const ownerClasses = [
    "ow-agent-avatar-owner",
    model.ownerKind === "organization" ? "ow-agent-avatar-org" : "",
    model.departed ? "ow-agent-avatar-departed" : "",
  ].filter(Boolean).join(" ");

  const showInitial = !model.ownerImage && !model.erased && !(model.ownerKind === "organization" && !model.ownerName);

  return (
    <span
      className={className ? `ow-agent-avatar ${className}` : "ow-agent-avatar"}
      style={{ width: size, height: size }}
      title={label}
      aria-label={label}
      data-testid="agent-avatar"
      data-composite="true"
      data-owner-kind={model.ownerKind}
      data-owner-state={model.ownerState}
    >
      <span
        className={ownerClasses}
        style={{ fontSize: Math.max(11, Math.round(size * 0.42)) }}
        aria-hidden="true"
        data-initial={showInitial ? model.ownerInitial : undefined}
      >
        {model.ownerImage ? (
          <img className="ow-agent-avatar-img" src={model.ownerImage} alt="" width={size} height={size} draggable={false}/>
        ) : model.erased ? (
          <Users size={Math.max(14, Math.round(size * 0.52))}/>
        ) : model.ownerKind === "organization" && !model.ownerName ? (
          <Building size={Math.max(14, Math.round(size * 0.52))}/>
        ) : null}
      </span>
      <span
        className="ow-agent-avatar-badge"
        style={{ width: model.badgeSize, height: model.badgeSize }}
        data-testid="agent-avatar-badge"
      >
        {renderFace(model.badgeFaceSize)}
      </span>
    </span>
  );
}

export default AgentAvatar;
