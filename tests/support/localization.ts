import { expect, type APIRequestContext } from "@playwright/test";
import type { LocalizationPreferencesView } from "../../platform/core/src/localization-settings";
import { SERVER } from "./workspace";

export async function preferences(request: APIRequestContext) {
  const answer = await request.post(`${SERVER}/workspace-api/capabilities/localization.preferences.get`, { data: {} });
  expect(answer.ok()).toBeTruthy();
  return await answer.json() as LocalizationPreferencesView;
}

export async function resetPreferences({ request }: { request: APIRequestContext }) {
  const view = await preferences(request);
  const expectedVersions = Object.fromEntries(Object.entries(view.preferences).filter(([, { own }]) => own !== undefined).map(([name, setting]) => [name, setting.version]));
  if (!Object.keys(expectedVersions).length) return;
  const response = await request.post(`${SERVER}/workspace-api/capabilities/localization.preferences.reset`, { data: { expectedVersions } });
  expect(response.ok()).toBeTruthy();
}

export async function setLanguage(request: APIRequestContext, value: string) {
  const { preferences: { uiLocale } } = await preferences(request);
  const response = await request.post(`${SERVER}/workspace-api/capabilities/localization.preferences.update`, { data: {
    changes: { uiLocale: { value, expectedVersion: uiLocale.version } },
  } });
  expect(response.ok()).toBeTruthy();
}
