import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { refreshSession } from "@open-workspace/client-core/account";
import { Avatar } from "@open-workspace/client-core/PersonAvatar";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { adminPrivilegeIds } from "@open-workspace/core/admin-privileges";
import { accountProfileSettings, avatarStyles, type AvatarStyle } from "@open-workspace/core/accounts";
import { directoryVisibilities, type Department, type DirectoryVisibility } from "@open-workspace/core/departments";
import {
  directoryAttributeTypes, directoryAttributeVisibilities, directoryProfileFields, directorySelfEditableFields,
  directorySharingModes, externalDirectorySharingModes,
  type DirectoryAdminSettings, type DirectoryAttributeDefinition, type DirectoryAttributeType,
  type DirectoryAttributeVisibility, type DirectoryProfileField, type DirectorySelfEditableField,
  type DirectorySharingMode, type ExternalDirectorySharingMode,
} from "@open-workspace/core/directory-admin";
import {
  DEFAULT_MINIMUM_GROUP_SIZE,
  HARD_FLOOR_MINIMUM_GROUP_SIZE,
  type OrganizationPrivacySettings,
} from "@open-workspace/core/privacy";
import { capability, Failure, Heading, useAnswer, useReader, useRefusal } from "./shared";

/*
 * Admin › Directory › Directory settings (BP38; ORG-BP-002):
 * Controls directory sharing, department directory visibility, external guest sharing rules,
 * profile field visibility, member self-editability, and custom directory attribute schemas.
 */

interface OrgSettingEntry {
  key: string;
  effective: { value?: unknown; locked?: { by: string; reason: string } };
  own?: { version: number };
}

export default function DirectorySettings() {
  const t = useT();
  const reader = useReader(adminPrivilegeIds.organizationDirectoryManage);
  const refusal = useRefusal();
  const settings = useAnswer<DirectoryAdminSettings>("organization.directory.settings.get");
  const departments = useAnswer<{ departments: Department[] }>("organization.department.list");
  const privacy = useAnswer<OrganizationPrivacySettings>("organization.privacy.get");

  const [minGroupSizeInput, setMinGroupSizeInput] = useState(String(DEFAULT_MINIMUM_GROUP_SIZE));
  const [privacySaving, setPrivacySaving] = useState(false);
  const [privacySaved, setPrivacySaved] = useState(false);
  const [privacyFailure, setPrivacyFailure] = useState("");

  const [sharing, setSharing] = useState<DirectorySharingMode>("enabled");
  const [externalSharing, setExternalSharing] = useState<ExternalDirectorySharingMode>("organization_users");
  const [directoryVisibility, setDirectoryVisibility] = useState<DirectoryVisibility>("everyone");
  const [visibleDeptIds, setVisibleDeptIds] = useState<string[]>([]);
  const [visibleFields, setVisibleFields] = useState<DirectoryProfileField[]>([]);
  const [editableFields, setEditableFields] = useState<DirectorySelfEditableField[]>([]);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [failure, setFailure] = useState("");

  const [attrKey, setAttrKey] = useState("");
  const [attrLabel, setAttrLabel] = useState("");
  const [attrType, setAttrType] = useState<DirectoryAttributeType>("text");
  const [attrVisibility, setAttrVisibility] = useState<DirectoryAttributeVisibility>("organization");
  const [attrSelfEditable, setAttrSelfEditable] = useState(false);
  const [attrBusy, setAttrBusy] = useState(false);
  const [attrFailure, setAttrFailure] = useState("");

  const [nameEditSetting, setNameEditSetting] = useState<OrgSettingEntry>();
  const [avatarEditSetting, setAvatarEditSetting] = useState<OrgSettingEntry>();
  const [avatarStyleSetting, setAvatarStyleSetting] = useState<OrgSettingEntry>();
  const [identityBusy, setIdentityBusy] = useState(false);
  const [pendingIdentity, setPendingIdentity] = useState<{ key: string; value: boolean | AvatarStyle }>();
  const [identitySaved, setIdentitySaved] = useState(false);
  const [identityFailure, setIdentityFailure] = useState("");

  const loadIdentitySettings = useCallback(async () => {
    if (!reader.administers) return;
    try {
      const listed = await capability<OrgSettingEntry[]>("admin.setting.list", { scope: "organization" });
      setNameEditSetting(listed.find((entry) => entry.key === accountProfileSettings.memberCanEditName));
      setAvatarEditSetting(listed.find((entry) => entry.key === accountProfileSettings.memberCanEditAvatar));
      setAvatarStyleSetting(listed.find((entry) => entry.key === accountProfileSettings.defaultAvatarStyle));
    } catch (error) {
      setIdentityFailure(refusal(error));
    }
  }, [reader.administers]);

  useEffect(() => {
    void loadIdentitySettings();
  }, [loadIdentitySettings]);

  const changeIdentitySetting = async (key: string, current: OrgSettingEntry | undefined, nextValue: boolean | AvatarStyle) => {
    setPendingIdentity({ key, value: nextValue });
    setIdentityBusy(true);
    setIdentityFailure("");
    setIdentitySaved(false);
    try {
      await capability("admin.setting.change", {
        key,
        value: nextValue,
        expectedVersion: current?.own?.version ?? 0,
      });
      if (key === accountProfileSettings.defaultAvatarStyle) await refreshSession();
      setIdentitySaved(true);
    } catch (error) {
      setIdentityFailure(refusal(error));
    } finally {
      await loadIdentitySettings().catch(() => undefined);
      setPendingIdentity(undefined);
      setIdentityBusy(false);
    }
  };

  useEffect(() => {
    if (!settings.answer) return;
    setSharing(settings.answer.sharing);
    setExternalSharing(settings.answer.externalSharing);
    setDirectoryVisibility(settings.answer.directoryVisibility);
    setVisibleDeptIds(settings.answer.directoryVisibleDepartments);
    setVisibleFields(settings.answer.visibleFields);
    setEditableFields(settings.answer.editableFields);
  }, [settings.answer]);

  useEffect(() => {
    if (!privacy.answer) return;
    setMinGroupSizeInput(String(privacy.answer.minimumGroupSize));
  }, [privacy.answer]);

  const savePrivacy = async (event: FormEvent) => {
    event.preventDefault();
    setPrivacySaving(true);
    setPrivacyFailure("");
    setPrivacySaved(false);
    const parsed = Number(minGroupSizeInput.trim());
    try {
      await capability<OrganizationPrivacySettings>("organization.privacy.update", {
        minimumGroupSize: parsed,
      });
      setPrivacySaved(true);
      privacy.reload();
    } catch (error) {
      setPrivacyFailure(refusal(error));
    } finally {
      setPrivacySaving(false);
    }
  };

  const toggleItem = <T extends string>(list: T[], value: T): T[] =>
    list.includes(value) ? list.filter((entry) => entry !== value) : [...list, value];

  const savePolicy = async (event: FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setFailure("");
    setSaved(false);
    try {
      await capability<DirectoryAdminSettings>("organization.directory.settings.update", {
        sharing,
        externalSharing,
        directoryVisibility,
        directoryVisibleDepartments: visibleDeptIds,
        visibleFields,
        editableFields,
      });
      setSaved(true);
      settings.reload();
    } catch (error) {
      setFailure(refusal(error));
    } finally {
      setSaving(false);
    }
  };

  const saveAttribute = async (event: FormEvent) => {
    event.preventDefault();
    setAttrBusy(true);
    setAttrFailure("");
    try {
      await capability<DirectoryAttributeDefinition>("organization.directory.attribute.save", {
        key: attrKey.trim().toLowerCase(),
        label: attrLabel.trim(),
        valueType: attrType,
        visibility: attrVisibility,
        selfEditable: attrSelfEditable,
      });
      setAttrKey("");
      setAttrLabel("");
      setAttrType("text");
      setAttrVisibility("organization");
      setAttrSelfEditable(false);
      settings.reload();
    } catch (error) {
      setAttrFailure(refusal(error));
    } finally {
      setAttrBusy(false);
    }
  };

  const deleteAttribute = async (key: string) => {
    setAttrBusy(true);
    setAttrFailure("");
    try {
      await capability("organization.directory.attribute.delete", { key });
      settings.reload();
    } catch (error) {
      setAttrFailure(refusal(error));
    } finally {
      setAttrBusy(false);
    }
  };

  const attributes = settings.answer?.customAttributes ?? [];
  const activeDepartments = (departments.answer?.departments ?? []).filter((dept) => dept.state === "active");
  const canEditName = nameEditSetting?.effective.value === true;
  const canEditAvatar = avatarEditSetting ? avatarEditSetting.effective.value !== false : true;
  const nameLockedAbove = nameEditSetting?.effective.locked && nameEditSetting.effective.locked.by !== "organization"
    ? nameEditSetting.effective.locked
    : undefined;
  const avatarLockedAbove = avatarEditSetting?.effective.locked && avatarEditSetting.effective.locked.by !== "organization"
    ? avatarEditSetting.effective.locked
    : undefined;

  return <>
    <Heading title={t("organization.dirAdmin.title")} lead={t("organization.dirAdmin.lead")}/>
    <Failure text={settings.failure || failure}/>
    {!settings.answer && !settings.failure && <LoadingBar label={t("organization.loading")}/>}

    {settings.answer && <form className="og-card" onSubmit={(event) => void savePolicy(event)}>
      <div className="ad-settings-group">
      <div className="ad-setting">
        <div className="ad-setting-head">
          <h3>{t("organization.dirAdmin.sharing")}</h3>
          <p>{t("organization.dirAdmin.sharingLead")}</p>
        </div>
        <fieldset className="ad-setting-body og-choices" disabled={!reader.administers || saving}>
          <legend className="og-hidden">{t("organization.dirAdmin.sharing")}</legend>
          {directorySharingModes.map((mode) => (
            <label key={mode} className="og-choice">
              <input type="radio" name="dir-sharing" value={mode} checked={sharing === mode} onChange={() => setSharing(mode)}/>
              <span>
                <strong>{t(`organization.dirAdmin.sharing.${mode}`)}</strong>
                <small>{t(`organization.dirAdmin.sharing.${mode}.lead`)}</small>
              </span>
            </label>
          ))}
        </fieldset>
      </div>

      <div className="ad-setting">
        <div className="ad-setting-head">
          <h3>{t("organization.dirAdmin.departmentScope")}</h3>
          <p>{t("organization.dirAdmin.departmentScopeLead")}</p>
        </div>
        <fieldset className="ad-setting-body og-choices" disabled={!reader.administers || saving}>
          <legend className="og-hidden">{t("organization.dirAdmin.departmentScope")}</legend>
          {directoryVisibilities.map((mode) => (
            <label key={mode} className="og-choice">
              <input type="radio" name="dir-dept-scope" value={mode} checked={directoryVisibility === mode} onChange={() => setDirectoryVisibility(mode)}/>
              <span>
                <strong>{t(`organization.dirAdmin.deptScope.${mode}`)}</strong>
              </span>
            </label>
          ))}
          {directoryVisibility === "selected_departments" && activeDepartments.length > 0 && (
            <div className="og-checkbox-grid">
              {activeDepartments.map((dept) => (
                <label key={dept.id} className="og-check">
                  <input
                    type="checkbox"
                    checked={visibleDeptIds.includes(dept.id)}
                    onChange={() => setVisibleDeptIds((current) => toggleItem(current, dept.id))}
                  />
                  <span>{dept.displayPath ?? dept.name}</span>
                </label>
              ))}
            </div>
          )}
        </fieldset>
      </div>

      <div className="ad-setting">
        <div className="ad-setting-head">
          <h3>{t("organization.dirAdmin.external")}</h3>
          <p>{t("organization.dirAdmin.externalLead")}</p>
        </div>
        <fieldset className="ad-setting-body og-choices" disabled={!reader.administers || saving}>
          <legend className="og-hidden">{t("organization.dirAdmin.external")}</legend>
          {externalDirectorySharingModes.map((mode) => (
            <label key={mode} className="og-choice">
              <input type="radio" name="dir-external" value={mode} checked={externalSharing === mode} onChange={() => setExternalSharing(mode)}/>
              <span>
                <strong>{t(`organization.dirAdmin.external.${mode}`)}</strong>
                <small>{t(`organization.dirAdmin.external.${mode}.lead`)}</small>
              </span>
            </label>
          ))}
        </fieldset>
      </div>

      <div className="ad-setting">
        <div className="ad-setting-head">
          <h3>{t("organization.dirAdmin.visibleFields")}</h3>
          <p>{t("organization.dirAdmin.visibleFieldsLead")}</p>
        </div>
        <fieldset className="ad-setting-body og-checkbox-grid" disabled={!reader.administers || saving}>
          <legend className="og-hidden">{t("organization.dirAdmin.visibleFields")}</legend>
          {directoryProfileFields.map((field) => (
            <label key={field} className="og-check">
              <input
                type="checkbox"
                checked={visibleFields.includes(field)}
                onChange={() => setVisibleFields((current) => toggleItem(current, field))}
              />
              <span>{t(`organization.dirAdmin.field.${field}`)}</span>
            </label>
          ))}
        </fieldset>
      </div>

      <div className="ad-setting">
        <div className="ad-setting-head">
          <h3>{t("organization.dirAdmin.editableFields")}</h3>
          <p>{t("organization.dirAdmin.editableFieldsLead")}</p>
        </div>
        <fieldset className="ad-setting-body og-checkbox-grid" disabled={!reader.administers || saving}>
          <legend className="og-hidden">{t("organization.dirAdmin.editableFields")}</legend>
          {directorySelfEditableFields.map((field) => (
            <label key={field} className="og-check">
              <input
                type="checkbox"
                checked={editableFields.includes(field)}
                onChange={() => setEditableFields((current) => toggleItem(current, field))}
              />
              <span>{t(`organization.dirAdmin.field.${field}`)}</span>
            </label>
          ))}
        </fieldset>
      </div>
      </div>

      {reader.administers && <div className="og-form-actions">
        {saved && <span className="ad-hint" role="status">{t("organization.saved")}</span>}
        <button type="submit" className="ad-button primary" disabled={saving}>{t("organization.save")}</button>
      </div>}
    </form>}

    <section className="og-section" aria-labelledby="og-identity-editing">
      <h2 id="og-identity-editing">{t("organization.dirAdmin.identityEditing.title")}</h2>
      <p className="ad-hint">{t("organization.dirAdmin.identityEditing.lead")}</p>
      <Failure text={identityFailure}/>
      <div className="og-card">
        <div className="ad-setting">
          <div className="ad-setting-head">
            <h3>{t("organization.dirAdmin.identityEditing.nameTitle")}</h3>
            <p>{t("organization.dirAdmin.identityEditing.nameLead")}</p>
          </div>
          <div className="ad-setting-body">
            <label className="og-check">
              <input
                type="checkbox"
                checked={pendingIdentity?.key === accountProfileSettings.memberCanEditName ? pendingIdentity.value === true : canEditName}
                disabled={!reader.administers || identityBusy || Boolean(nameLockedAbove)}
                onChange={(event) => void changeIdentitySetting(accountProfileSettings.memberCanEditName, nameEditSetting, event.target.checked)}
              />
              <span>{t("organization.dirAdmin.identityEditing.nameToggle")}</span>
            </label>
          </div>
        </div>
        <div className="ad-setting">
          <div className="ad-setting-head">
            <h3>{t("organization.dirAdmin.identityEditing.avatarTitle")}</h3>
            <p>{t("organization.dirAdmin.identityEditing.avatarLead")}</p>
          </div>
          <div className="ad-setting-body">
            <label className="og-check">
              <input
                type="checkbox"
                checked={pendingIdentity?.key === accountProfileSettings.memberCanEditAvatar ? pendingIdentity.value === true : canEditAvatar}
                disabled={!reader.administers || identityBusy || Boolean(avatarLockedAbove)}
                onChange={(event) => void changeIdentitySetting(accountProfileSettings.memberCanEditAvatar, avatarEditSetting, event.target.checked)}
              />
              <span>{t("organization.dirAdmin.identityEditing.avatarToggle")}</span>
            </label>
          </div>
        </div>
        <div className="ad-setting">
          <div className="ad-setting-head">
            <h3 id="og-default-avatar">{t("organization.dirAdmin.avatarStyle.title")}</h3>
            <p id="og-default-avatar-help">{t("organization.dirAdmin.avatarStyle.lead")}</p>
          </div>
          <fieldset className="ad-setting-body og-avatar-options" aria-labelledby="og-default-avatar" aria-describedby="og-default-avatar-help"
            disabled={!reader.administers || identityBusy || !avatarStyleSetting || Boolean(avatarStyleSetting.effective.locked && avatarStyleSetting.effective.locked.by !== "organization")}>
            {avatarStyles.map(style => <label key={style} className="og-avatar-option">
              <span><input type="radio" name="default-avatar-style" value={style}
                checked={(pendingIdentity?.key === accountProfileSettings.defaultAvatarStyle ? pendingIdentity.value : avatarStyleSetting?.effective.value) === style}
                onChange={() => void changeIdentitySetting(accountProfileSettings.defaultAvatarStyle, avatarStyleSetting, style)}/>
                {t(`organization.dirAdmin.avatarStyle.${style}`)}</span>
              <span className="og-avatar-samples" aria-hidden="true">
                {["Alex", "Sam", "Jo", "Kim"].map(name => <Avatar key={name} user={{ id: name, name }} size={32} avatarStyle={style}/>)}
              </span>
            </label>)}
          </fieldset>
        </div>
        {identitySaved && !identityFailure && <span className="ad-hint" role="status">{t("organization.saved")}</span>}
      </div>
    </section>

    <section className="og-section" aria-labelledby="og-custom-attrs">
      <h2 id="og-custom-attrs">{t("organization.dirAdmin.attributes.title")}</h2>
      <p className="ad-hint">{t("organization.dirAdmin.attributes.lead")}</p>
      <Failure text={attrFailure}/>
      {attributes.length === 0
        ? <p className="ad-message">{t("organization.dirAdmin.attributes.none")}</p>
        : <div className="og-table-wrap"><table className="ad-table og-table" aria-label={t("organization.dirAdmin.attributes.title")}>
          <thead><tr>
            <th>{t("organization.dirAdmin.attributes.key")}</th>
            <th>{t("organization.dirAdmin.attributes.label")}</th>
            <th>{t("organization.dirAdmin.attributes.type")}</th>
            <th>{t("organization.dirAdmin.attributes.visibility")}</th>
            <th>{t("organization.dirAdmin.attributes.selfEditable")}</th>
            {reader.administers && <th><span className="og-hidden">{t("organization.actions")}</span></th>}
          </tr></thead>
          <tbody>{attributes.map((attr) => (
            <tr key={attr.key}>
              <td><code className="ad-code">{attr.key}</code></td>
              <td>{attr.label}</td>
              <td>{t(`organization.dirAdmin.attrType.${attr.valueType}`)}</td>
              <td>{t(`organization.dirAdmin.attrVis.${attr.visibility}`)}</td>
              <td>{attr.selfEditable ? t("organization.dirAdmin.yes") : t("organization.dirAdmin.no")}</td>
              {reader.administers && <td className="og-row-actions">
                <button type="button" className="ad-button" disabled={attrBusy} onClick={() => void deleteAttribute(attr.key)}>
                  {t("organization.dirAdmin.attributes.delete")}
                </button>
              </td>}
            </tr>
          ))}</tbody>
        </table></div>}

      {reader.administers && <form className="og-card og-attr-form" onSubmit={(event) => void saveAttribute(event)}>
        <h3>{t("organization.dirAdmin.attributes.add")}</h3>
        <div className="og-attr-grid">
          <label className="og-field">
            {t("organization.dirAdmin.attributes.key")}
            <input className="ad-input" required pattern="[a-z][a-z0-9_]{1,47}" maxLength={48} value={attrKey}
              placeholder={t("organization.dirAdmin.attributes.keyPlaceholder")}
              onChange={(event) => setAttrKey(event.target.value.toLowerCase())}/>
          </label>
          <label className="og-field">
            {t("organization.dirAdmin.attributes.label")}
            <input className="ad-input" required maxLength={80} value={attrLabel}
              placeholder={t("organization.dirAdmin.attributes.labelPlaceholder")}
              onChange={(event) => setAttrLabel(event.target.value)}/>
          </label>
          <label className="og-field">
            {t("organization.dirAdmin.attributes.type")}
            <SelectControl className="ad-input" value={attrType} onChange={(event) => setAttrType(event.target.value as DirectoryAttributeType)}>
              {directoryAttributeTypes.map((type) => <option key={type} value={type}>{t(`organization.dirAdmin.attrType.${type}`)}</option>)}
            </SelectControl>
          </label>
          <label className="og-field">
            {t("organization.dirAdmin.attributes.visibility")}
            <SelectControl className="ad-input" value={attrVisibility} onChange={(event) => setAttrVisibility(event.target.value as DirectoryAttributeVisibility)}>
              {directoryAttributeVisibilities.map((vis) => <option key={vis} value={vis}>{t(`organization.dirAdmin.attrVis.${vis}`)}</option>)}
            </SelectControl>
          </label>
        </div>
        <label className="og-check">
          <input type="checkbox" checked={attrSelfEditable} onChange={(event) => setAttrSelfEditable(event.target.checked)}/>
          <span>{t("organization.dirAdmin.attributes.selfEditableHint")}</span>
        </label>
        <div className="og-form-actions">
          <button type="submit" className="ad-button primary" disabled={attrBusy || !attrKey.trim() || !attrLabel.trim()}>
            {t("organization.dirAdmin.attributes.save")}
          </button>
        </div>
      </form>}
    </section>

    <section className="og-section" aria-labelledby="og-privacy-heading">
      <h2 id="og-privacy-heading">{t("organization.privacy.title")}</h2>
      <p className="ad-hint">{t("organization.privacy.lead", { defaultSize: DEFAULT_MINIMUM_GROUP_SIZE, floor: HARD_FLOOR_MINIMUM_GROUP_SIZE })}</p>
      <Failure text={privacyFailure}/>
      {privacy.answer && (
        <form className="og-card" noValidate onSubmit={(event) => void savePrivacy(event)}>
          <div className="ad-setting">
            <div className="ad-setting-head">
              <h3>{t("organization.privacy.minimumGroupSize")}</h3>
              <p>{t("organization.privacy.minimumGroupSizeLead", { floor: privacy.answer.hardFloor })}</p>
            </div>
            <div className="ad-setting-body">
              <label className="og-field">
                {t("organization.privacy.minimumGroupSizeLabel")}
                <input
                  type="number"
                  inputMode="numeric"
                  className="ad-input"
                  value={minGroupSizeInput}
                  disabled={!reader.administers || privacySaving}
                  onChange={(event) => { setMinGroupSizeInput(event.target.value); setPrivacySaved(false); }}
                />
              </label>
            </div>
          </div>
          {reader.administers && (
            <div className="og-form-actions">
              {privacySaved && <span className="ad-hint" role="status">{t("organization.saved")}</span>}
              <button type="submit" className="ad-button primary" disabled={privacySaving}>
                {t("organization.save")}
              </button>
            </div>
          )}
        </form>
      )}
    </section>
  </>;
}
