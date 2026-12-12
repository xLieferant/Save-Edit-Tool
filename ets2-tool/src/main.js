import { currencyCode, distanceUnit, displayDistance, formatGameMoney } from "./modules/shared/game_units.js";
import { diagnosticInvoke } from "./modules/shared/diagnostics_runtime.js";
import { openThemeSettings } from "./modules/shared/theme_settings.js";
import { t, localizeError, translateDocument, invalidateTranslations } from "./modules/shared/i18n.js";
import { notify } from "./modules/shared/notifications.js";
import { frontendState, readPreference, savePreference } from "./modules/shared/frontend_state.js";
import "./modules/shared/desktop.js";
import { addPickerSearch } from "./modules/shared/picker_search.js";
import { loadTools, refreshSaveTools, activeTab, openCloneProfileModal, openModalMulti, openModalText } from "./app.js";
import { updateToolImagesForGame } from "./tools.js";
import { getLevelForXp, getLevelProgress, loadLevelTable } from "./js/level-system.js";

// Allow loading the UI in a normal browser (no Tauri APIs) so the HTML preview
// still has working click handlers and basic navigation.
const tauri = window.__TAURI__;
const hasTauri = Boolean(tauri?.core?.invoke);

const app = hasTauri ? tauri.app : null;
const openUrl = hasTauri ? tauri.opener.openUrl : async () => {};
const tauriInvoke = hasTauri ? diagnosticInvoke : async () => {
  throw new Error("Tauri API not available");
};
const convertFileSrc = hasTauri ? tauri.core.convertFileSrc : (path) => path;
const listen = hasTauri ? tauri.event.listen : async () => () => {};

let applySetting = () => {};
let checkUpdaterOnStartup = () => {};
let manualUpdateCheck = () => {};
let scheduleSaveSafetyRefresh = () => {};
const UPDATE_START_DELAY_MS = 2500;

const SAVE_MUTATION_COMMANDS = new Set([
  "edit_career_xp",
  "apply_custom_reset_values",
  "apply_active_truck_switch",
  "apply_active_trailer_switch",
  "generate_ai_drivers",
  "update_ai_driver_truck",
  "remove_ai_drivers",
  "relinquish_empty_garages",
  "relinquish_garage_ownership",
  "assign_random_garage_resources",
  "apply_save_health_fix",
  "purchase_garage",
  "buy_all_garages",
  "upgrade_owned_garage",
  "update_garage",
  "apply_setting",
  "edit_config_value",
  "edit_console_value",
  "edit_convoy_value",
  "edit_developer_value",
  "edit_level",
  "edit_money",
  "apply_map_discovery",
  "edit_parking_doubles_value",
  "edit_player_experience",
  "edit_player_money",
  "edit_save_config_value",
  "edit_skill_value",
  "edit_traffic_value",
  "edit_truck_odometer",
  "edit_xp",
  "refuel_player_truck",
  "repair_player_trailer",
  "repair_player_truck",
  "restore_backup",
  "undo_last_save_change",
  "set_player_trailer_cargo_mass",
  "set_player_trailer_license_plate",
  "set_player_truck_fuel",
  "set_player_truck_license_plate",
  "set_player_truck_wear",
]);

let lastSelectedGame = null;
const CAREER_LOAD_ERROR = "ui.career_load_failed";
const isStandaloneEditorPage = Boolean(window.__ETS2_STANDALONE_EDITOR__)
  || window.location.pathname === "/pages/save-editor/index.html";
const GITHUB_PUBLIC_LOCK = true; // TEMP_GITHUB_BUILD

function ensureUiErrorBanner() {
  let banner = document.getElementById("careerLoadFallback");
  if (!banner && document.body) {
    banner = document.createElement("div");
    banner.id = "careerLoadFallback";
    banner.style.cssText = [
      "position: fixed",
      "top: 16px",
      "right: 16px",
      "z-index: 5000",
      "padding: 12px 16px",
      "border-radius: 14px",
      "background: rgba(255, 77, 79, 0.94)",
      "color: #ffffff",
      "font: 600 14px/1.4 Bahnschrift, Segoe UI, sans-serif",
      "box-shadow: 0 18px 42px rgba(0, 0, 0, 0.28)",
      "display: none",
    ].join("; ");
    document.body.appendChild(banner);
  }
  return banner;
}

function showCareerLoadFailure(error) {
  console.error("[career] fallback activated", error);
  const banner = ensureUiErrorBanner();
  if (banner) {
    banner.dataset.translate = CAREER_LOAD_ERROR;
    void t(CAREER_LOAD_ERROR).then((text) => { banner.textContent = text; });
    banner.style.display = "block";
  }
  document.body?.classList.remove("mode-career");
  document.body?.classList.add("mode-editor");
  document.getElementById("hubScreen")?.classList.add("is-hidden");
  const profileStatus = document.getElementById("profile-status");
  if (profileStatus) void t(CAREER_LOAD_ERROR).then((text) => { profileStatus.textContent = text; });
  const careerConnectionNote = document.getElementById("careerConnectionNote");
  if (careerConnectionNote) void t(CAREER_LOAD_ERROR).then((text) => { careerConnectionNote.textContent = text; });
}

function clearCareerLoadFailure() {
  const banner = document.getElementById("careerLoadFallback");
  if (banner) {
    banner.style.display = "none";
  }
  const profileStatus = document.getElementById("profile-status");
  if (profileStatus?.textContent === banner?.textContent) {
    profileStatus.textContent = "";
  }
  const careerConnectionNote = document.getElementById("careerConnectionNote");
  if (careerConnectionNote?.textContent === banner?.textContent) {
    careerConnectionNote.textContent = "";
  }
}

async function safeInvoke(command, args = {}, options = {}) {
  const {
    fallback = null,
    rethrow = false,
    silent = false,
  } = options;

  let trackedMutation = false;
  try {
    if (SAVE_MUTATION_COMMANDS.has(command) && (window.saveSync?.accepting || window.saveSync?.blockWrites)) {
      throw "save_sync.conflict";
    }
    if (SAVE_MUTATION_COMMANDS.has(command) && window.saveSync) {
      window.saveSync.mutations++;
      trackedMutation = true;
    }
    const result = await tauriInvoke(command, args);
    if (SAVE_MUTATION_COMMANDS.has(command)) {
      scheduleSaveSafetyRefresh(command, result);
    }
    return result;
  } catch (error) {
    console.error("[invoke:fail]", command, error);
    if (!silent && ["hub_get_mode", "career_get_status", "career_get_overview"].includes(command)) {
      showCareerLoadFailure(error);
    }
    if (rethrow) throw error;
    return fallback;
  } finally {
    if (trackedMutation && window.saveSync) window.saveSync.mutations = Math.max(0, window.saveSync.mutations - 1);
  }
}

const invokeStrict = (command, args = {}) => safeInvoke(command, args, { rethrow: true, silent: true });
const invoke = (command, args = {}) =>
  safeInvoke(command, args, {
    rethrow: true,
    silent: !["hub_get_mode", "career_get_status", "career_get_overview"].includes(command),
  });

window.invoke = invoke;
window.applySetting = (...args) => applySetting(...args);

function formatTelemetryNumber(value, digits = 0) {
  return Number(value ?? 0).toLocaleString(undefined, {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

function formatCurrency(value) {
  return formatGameMoney(value ?? 0);
}

function formatDistance(value) {
  return `${formatTelemetryNumber(displayDistance(value ?? 0), 1)} ${distanceUnit()}`;
}

function formatRatePerKm(value) {
  return `${currencyCode()} ${formatTelemetryNumber(Number(value ?? 0) * (distanceUnit() === "mi" ? 1.609344 : 1), 2)}/${distanceUnit()}`;
}

function formatMultiplier(value) {
  return `x${formatTelemetryNumber(value ?? 0, 2)}`;
}

function formatDurationCompact(value) {
  const totalSeconds = Math.max(0, Number(value ?? 0));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  if (hours > 0) {
    return `${hours}h ${String(minutes).padStart(2, "0")}m`;
  }
  return `${minutes}m`;
}

function formatDateTime(value) {
  if (!value) return "-";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString(undefined, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function humanizeToken(value) {
  return String(value ?? "")
    .replaceAll(/[_-]+/g, " ")
    .replaceAll(/\s+/g, " ")
    .trim()
    .replace(/\b\w/g, (match) => match.toUpperCase());
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\"", "&quot;")
    .replaceAll("'", "&#39;");
}

async function copyTextToClipboard(text) {
  const value = String(text ?? "");
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(value);
    return;
  }

  const input = document.createElement("textarea");
  input.value = value;
  input.setAttribute("readonly", "true");
  input.style.position = "fixed";
  input.style.opacity = "0";
  document.body.appendChild(input);
  input.select();
  document.execCommand("copy");
  input.remove();
}

function deriveLevel(xp, levelTable = []) {
  return getLevelForXp(xp, levelTable);
}

function formatLevelProgressText(progress, maxLabel) {
  if (!progress) return "-";
  if (progress.isMaxLevel) return maxLabel;
  return `${Math.round(progress.progressPercent)}% | ${Math.round(progress.xpIntoLevel)} / ${Math.round(progress.xpNeededForNextLevel)}`;
}

function getThemeFallbackIcon() {
  return document.body.classList.contains("theme-light")
    ? "images/icon_Black.png"
    : "images/icon_White.png";
}

function toggleGithubLockState(element, locked, options = {}) {
  if (!element) return;
  const { disable = false, tabIndex = "-1" } = options;
  element.classList.toggle("github-lock-disabled", locked);
  if (locked) {
    element.setAttribute("aria-disabled", "true");
    if (disable && "disabled" in element) {
      element.disabled = true;
    }
    if (tabIndex !== null) {
      element.setAttribute("tabindex", tabIndex);
    }
    return;
  }
  element.removeAttribute("aria-disabled");
  if (disable && "disabled" in element) {
    element.disabled = false;
  }
  if (tabIndex !== null) {
    element.removeAttribute("tabindex");
  }
}

function resolveProfileIcon(profile) {
  if (profile?.avatar) {
    return profile.avatar.startsWith("data:")
      ? profile.avatar
      : convertFileSrc(profile.avatar);
  }
  return getThemeFallbackIcon();
}

function handleIconError(img) {
  img.onerror = null;
  img.src = getThemeFallbackIcon();
  img.removeAttribute("data-has-avatar");
}

function updateAllProfileIcons() {
  const fallback = getThemeFallbackIcon();
  document.querySelectorAll(".profile-icon-dropdown").forEach((img) => {
    if (!img.dataset.hasAvatar) {
      img.src = fallback;
    }
  });
  if (!window.selectedProfileHasAvatar) {
    document
      .querySelectorAll("#activeProfileIcon, .nav-icon-profile")
      .forEach((img) => (img.src = fallback));
  }
}

new MutationObserver(updateAllProfileIcons).observe(document.body, {
  attributes: true,
  attributeFilter: ["class"],
});

async function translateUI() {
  await translateDocument(document);
}

window.t = t;
window.translateUI = translateUI;

window.showToast = async function (messageOrKey, options = {}, type = "info") {
  const resolvedOptions = typeof options === "string" ? {} : options;
  const resolvedType = typeof options === "string" ? options : type;
  const message = await t(messageOrKey, resolvedOptions);
  return notify(message, { ...resolvedOptions, type: resolvedType });
};

async function appVersion() {
  try {
    return await app.getVersion();
  } catch (error) {
    console.error("Version load failed:", error);
    return "0.0.0";
  }
}

async function logUserAction(action, stage = "start") {
  try {
    await safeInvoke("log_user_action", { action, stage }, { silent: true });
  } catch (error) {
    console.warn("User log failed:", error);
  }
}

window.logUserAction = logUserAction;

document.addEventListener("DOMContentLoaded", async () => {
  try {
    console.log("[ui] boot start");

    if (hasTauri) {
      try {
        ({ applySetting } = await import("./js/applySetting.js"));
      } catch (error) {
        console.warn("[ui] applySetting module load failed", error);
      }
    }

    await translateUI();
    setTimeout(async () => {
      try {
        ({ checkUpdaterOnStartup, manualUpdateCheck } = await import("./js/updater.js"));
        await checkUpdaterOnStartup(window.showToast);
      } catch (error) {
        console.warn("[updater] check failed but app continues", error);
      }
    }, UPDATE_START_DELAY_MS);
    document.body.classList.add("mode-editor");
    if (GITHUB_PUBLIC_LOCK) {
      document.body.classList.add("github-public-lock"); // TEMP_GITHUB_BUILD
    }

  const refs = {
    appNavToggle: document.getElementById("appNavToggle"),
    hubScreen: document.getElementById("hubScreen"),
    hubHomeBtn: document.getElementById("hubHomeBtn"),
    hubCareerCard: document.getElementById("hubCareerCard"),
    hubEditorCard: document.getElementById("hubEditorCard"),
    pickerBackdrop: document.getElementById("pickerBackdrop"),
    pickerOverlayRoot: document.getElementById("pickerOverlayRoot"),
    profileStatus: document.getElementById("profile-status"),
    profilePicker: document.querySelector(".profile-picker"),
    profileNameDisplay: document.getElementById("profileNameDisplay"),
    profileDropdownList: document.getElementById("profileDropdownList"),
    savePicker: document.querySelector(".save-picker"),
    saveNameDisplay: document.getElementById("saveName"),
    saveDropdownList: document.getElementById("saveDropdownList"),
    openSaveModalBtn: document.getElementById("openSaveModal"),
    ets2Btn: document.getElementById("ets2Btn"),
    atsBtn: document.getElementById("atsBtn"),
    editorModeBtn: document.getElementById("editorModeBtn"),
    careerModeBtn: document.getElementById("careerModeBtn"),
    saveColorSchemeBtn: document.getElementById("saveColorSchemeBtn"),
    saveSafeModeBtn: document.getElementById("saveSafeModeBtn"),
    saveAdvancedModeBtn: document.getElementById("saveAdvancedModeBtn"),
    editorModeNotice: document.getElementById("editorModeNotice"),
    editorProfileValue: document.getElementById("editorProfileValue"),
    editorSaveValue: document.getElementById("editorSaveValue"),
    editorMoneyValue: document.getElementById("editorMoneyValue"),
    editorXpValue: document.getElementById("editorXpValue"),
    editorLevelValue: document.getElementById("editorLevelValue"),
    editorFleetValue: document.getElementById("editorFleetValue"),
    editorFleetCard: document.getElementById("editorFleetCard"),
    editorStageTitle: document.getElementById("editorStageTitle"),
    editorStageSummary: document.getElementById("editorStageSummary"),
    modalRecoveryCenter: document.getElementById("modalRecoveryCenter"),
    modalRecoveryCenterClose: document.getElementById("modalRecoveryCenterClose"),
    recoveryCenterModalContent: document.getElementById("recoveryCenterModalContent"),
    saveResetUndoStatus: document.getElementById("saveResetUndoStatus"),
    saveResetHint: document.getElementById("saveResetHint"),
    resetMoney: document.getElementById("resetMoney"),
    resetLevel: document.getElementById("resetLevel"),
    resetXp: document.getElementById("resetXp"),
    applyResetValuesBtn: document.getElementById("applyResetValuesBtn"),
    undoLastChangeBtn: document.getElementById("undoLastChangeBtn"),
    modalSafeValueReset: document.getElementById("modalSafeValueReset"),
    modalSafeValueResetClose: document.getElementById("modalSafeValueResetClose"),
    modalEts2DataLocation: document.getElementById("modalEts2DataLocation"),
    modalEts2DataLocationClose: document.getElementById("modalEts2DataLocationClose"),
    ets2DataLocationStatusPill: document.getElementById("ets2DataLocationStatusPill"),
    ets2DataLocationDefaultBtn: document.getElementById("ets2DataLocationDefaultBtn"),
    ets2DataLocationCustomBtn: document.getElementById("ets2DataLocationCustomBtn"),
    ets2DataLocationBrowseBtn: document.getElementById("ets2DataLocationBrowseBtn"),
    ets2DataLocationResetBtn: document.getElementById("ets2DataLocationResetBtn"),
    ets2DataLocationRefreshBtn: document.getElementById("ets2DataLocationRefreshBtn"),
    ets2DataLocationValidation: document.getElementById("ets2DataLocationValidation"),
    ets2DataLocationHomedir: document.getElementById("ets2DataLocationHomedir"),
    ets2DataLocationGameDir: document.getElementById("ets2DataLocationGameDir"),
    ets2DataLocationProfilesCount: document.getElementById("ets2DataLocationProfilesCount"),
    ets2DataLocationProfilesPath: document.getElementById("ets2DataLocationProfilesPath"),
    ets2DataLocationSteamProfilesCount: document.getElementById("ets2DataLocationSteamProfilesCount"),
    ets2DataLocationSteamProfilesPath: document.getElementById("ets2DataLocationSteamProfilesPath"),
    ets2DataLocationLocalModsCount: document.getElementById("ets2DataLocationLocalModsCount"),
    ets2DataLocationLocalModsPath: document.getElementById("ets2DataLocationLocalModsPath"),
    ets2DataLocationConfigPath: document.getElementById("ets2DataLocationConfigPath"),
    ets2DataLocationLogPath: document.getElementById("ets2DataLocationLogPath"),
    ets2DataLocationCrashPath: document.getElementById("ets2DataLocationCrashPath"),
    modalUserLogs: document.getElementById("modalUserLogs"),
    modalUserLogsClose: document.getElementById("modalUserLogsClose"),
    userLogsStatusPill: document.getElementById("userLogsStatusPill"),
    userLogsPath: document.getElementById("userLogsPath"),
    userLogsSize: document.getElementById("userLogsSize"),
    userLogsWarnings: document.getElementById("userLogsWarnings"),
    userLogsErrors: document.getElementById("userLogsErrors"),
    userLogsUpdated: document.getElementById("userLogsUpdated"),
    userLogsViewer: document.getElementById("userLogsViewer"),
    userLogsRefreshBtn: document.getElementById("userLogsRefreshBtn"),
    userLogsExportBtn: document.getElementById("userLogsExportBtn"),
    userLogsClearBtn: document.getElementById("userLogsClearBtn"),
    userLogsFilterButtons: [...document.querySelectorAll("[data-user-log-filter]")],
    recoveryStatusProfile: document.getElementById("recoveryStatusProfile"),
    recoveryStatusSave: document.getElementById("recoveryStatusSave"),
    recoveryStatusScan: document.getElementById("recoveryStatusScan"),
    recoveryStatusBackups: document.getElementById("recoveryStatusBackups"),
    saveHealthStatusDot: document.getElementById("saveHealthStatusDot"),
    saveHealthStatusText: document.getElementById("saveHealthStatusText"),
    saveHealthSummary: document.getElementById("saveHealthSummary"),
    saveHealthDetailsToggle: document.getElementById("saveHealthDetailsToggle"),
    saveHealthDetails: document.getElementById("saveHealthDetails"),
    saveHealthProblems: document.getElementById("saveHealthProblems"),
    saveHealthRefreshBtn: document.getElementById("saveHealthRefreshBtn"),
    saveHealthDeepScanBtn: document.getElementById("saveHealthDeepScanBtn"),
    saveReportCopyBtn: document.getElementById("saveReportCopyBtn"),
    saveLogsExportBtn: document.getElementById("saveLogsExportBtn"),
    saveBackupStatusDot: document.getElementById("saveBackupStatusDot"),
    saveBackupRefreshBtn: document.getElementById("saveBackupRefreshBtn"),
    saveBackupStatusText: document.getElementById("saveBackupStatusText"),
    saveBackupSummary: document.getElementById("saveBackupSummary"),
    saveBackupDetailsToggle: document.getElementById("saveBackupDetailsToggle"),
    saveBackupDetails: document.getElementById("saveBackupDetails"),
    saveBackupList: document.getElementById("saveBackupList"),
    restorePreviewStatusDot: document.getElementById("restorePreviewStatusDot"),
    restorePreviewStatusText: document.getElementById("restorePreviewStatusText"),
    restorePreviewSummary: document.getElementById("restorePreviewSummary"),
    openRestorePreviewBtn: document.getElementById("openRestorePreviewBtn"),
    modalRestorePreview: document.getElementById("modalRestorePreview"),
    modalRestorePreviewClose: document.getElementById("modalRestorePreviewClose"),
    restorePreviewModalSummary: document.getElementById("restorePreviewModalSummary"),
    restorePreviewModalState: document.getElementById("restorePreviewModalState"),
    restorePreviewModalContent: document.getElementById("restorePreviewModalContent"),
    restorePreviewLabel: document.getElementById("restorePreviewLabel"),
    restorePreviewMeta: document.getElementById("restorePreviewMeta"),
    restorePreviewEmpty: document.getElementById("restorePreviewEmpty"),
    restorePreviewNotes: document.getElementById("restorePreviewNotes"),
    restorePreviewFiles: document.getElementById("restorePreviewFiles"),
    restoreBackupBtn: document.getElementById("restoreBackupBtn"),
    statusGameRunning: document.getElementById("statusGameRunning"),
    statusPluginInstalled: document.getElementById("statusPluginInstalled"),
    statusSdkConnected: document.getElementById("statusSdkConnected"),
    userMenuBtn: document.getElementById("userMenuBtn"),
    userMenuLabel: document.getElementById("userMenuLabel"),
    userMenuDropdown: document.getElementById("userMenuDropdown"),
    userMenuIdentity: document.getElementById("userMenuIdentity"),
    userMenuRole: document.getElementById("userMenuRole"),
    userMenuLogin: document.getElementById("userMenuLogin"),
    userMenuLogout: document.getElementById("userMenuLogout"),
    userMenuAdmin: document.getElementById("userMenuAdmin"),
    careerSidebarBalance: document.getElementById("careerSidebarBalance"),
    careerSidebarCompany: document.getElementById("careerSidebarCompany"),
    careerDashboardShell: document.querySelector(".career-dashboard-shell"),
    careerDetailHost: document.getElementById("careerDetailHost"),
    careerAuthGate: document.getElementById("careerAuthGate"),
    careerAuthStatus: document.getElementById("careerAuthStatus"),
    careerLoginView: document.getElementById("careerLoginView"),
    careerOnboardingView: document.getElementById("careerOnboardingView"),
    careerLoginEmail: document.getElementById("careerLoginEmail"),
    careerLoginPassword: document.getElementById("careerLoginPassword"),
    careerLoginSubmit: document.getElementById("careerLoginSubmit"),
    careerLoginCancel: document.getElementById("careerLoginCancel"),
    careerLoginError: document.getElementById("careerLoginError"),
    careerAuthLoginTab: document.getElementById("careerAuthLoginTab"),
    careerAuthRegisterTab: document.getElementById("careerAuthRegisterTab"),
    careerAuthLoginPanel: document.getElementById("careerAuthLoginPanel"),
    careerForgotPasswordGate: document.getElementById("careerForgotPasswordGate"),
    careerForgotPasswordOpen: document.getElementById("careerForgotPasswordOpen"),
    careerAuthResetPanel: document.getElementById("careerAuthResetPanel"),
    careerResetEmail: document.getElementById("careerResetEmail"),
    careerResetRecoveryCode: document.getElementById("careerResetRecoveryCode"),
    careerResetNewPassword: document.getElementById("careerResetNewPassword"),
    careerResetPasswordConfirm: document.getElementById("careerResetPasswordConfirm"),
    careerResetError: document.getElementById("careerResetError"),
    careerResetSubmit: document.getElementById("careerResetSubmit"),
    careerResetCancel: document.getElementById("careerResetCancel"),
    careerAuthRegisterPanel: document.getElementById("careerAuthRegisterPanel"),
    careerRegisterUsername: document.getElementById("careerRegisterUsername"),
    careerRegisterEmail: document.getElementById("careerRegisterEmail"),
    careerRegisterPassword: document.getElementById("careerRegisterPassword"),
    careerRegisterPasswordConfirm: document.getElementById("careerRegisterPasswordConfirm"),
    careerRegisterConsentPrivacy: document.getElementById("careerRegisterConsentPrivacy"),
    careerRegisterConsentTerms: document.getElementById("careerRegisterConsentTerms"),
    careerRegisterSubmit: document.getElementById("careerRegisterSubmit"),
    careerRegisterError: document.getElementById("careerRegisterError"),
    careerOnboardingJoinTab: document.getElementById("careerOnboardingJoinTab"),
    careerOnboardingCreateTab: document.getElementById("careerOnboardingCreateTab"),
    careerOnboardingJoinView: document.getElementById("careerOnboardingJoinView"),
    careerOnboardingCreateView: document.getElementById("careerOnboardingCreateView"),
    careerCompanySearch: document.getElementById("careerCompanySearch"),
    careerCompanyList: document.getElementById("careerCompanyList"),
    careerCompanyListEmpty: document.getElementById("careerCompanyListEmpty"),
    careerCompanyName: document.getElementById("careerCompanyName"),
    careerCompanyLocation: document.getElementById("careerCompanyLocation"),
    careerCompanyLanguage: document.getElementById("careerCompanyLanguage"),
    careerCompanyGame: document.getElementById("careerCompanyGame"),
    careerCompanyLogo: document.getElementById("careerCompanyLogo"),
    careerCompanyHeader: document.getElementById("careerCompanyHeader"),
    careerCompanyDescription: document.getElementById("careerCompanyDescription"),
    careerCompanyCreateSubmit: document.getElementById("careerCompanyCreateSubmit"),
    careerCompanyCreateError: document.getElementById("careerCompanyCreateError"),
    careerHeroTitle: document.getElementById("careerHeroTitle"),
    careerGameLabel: document.getElementById("careerGameLabel"),
    careerConnectionNote: document.getElementById("careerConnectionNote"),
    careerCompanyValue: document.getElementById("careerCompanyValue"),
    careerBalanceValue: document.getElementById("careerBalanceValue"),
    careerReputationValue: document.getElementById("careerReputationValue"),
    careerFleetStatusValue: document.getElementById("careerFleetStatusValue"),
    careerProfileAvatar: document.getElementById("careerProfileAvatar"),
    careerProfileName: document.getElementById("careerProfileName"),
    careerRoleBadge: document.getElementById("careerRoleBadge"),
    careerCompanyHeadline: document.getElementById("careerCompanyHeadline"),
    careerLevelValue: document.getElementById("careerLevelValue"),
    careerXpValue: document.getElementById("careerXpValue"),
    careerLevelProgressFill: document.getElementById("careerLevelProgressFill"),
    careerLevelProgressText: document.getElementById("careerLevelProgressText"),
    careerStatusGameRunning: document.getElementById("careerStatusGameRunning"),
    careerStatusPluginInstalled: document.getElementById("careerStatusPluginInstalled"),
    careerStatusSdkConnected: document.getElementById("careerStatusSdkConnected"),
    careerSpeedDial: document.getElementById("careerSpeedDial"),
    careerSpeedValue: document.getElementById("careerSpeedValue"),
    careerGearValue: document.getElementById("careerGearValue"),
    careerFuelValue: document.getElementById("careerFuelValue"),
    careerFuelPercent: document.getElementById("careerFuelPercent"),
    careerFuelBarFill: document.getElementById("careerFuelBarFill"),
    careerRpmValue: document.getElementById("careerRpmValue"),
    careerJobCard: document.getElementById("careerJobCard"),
    careerJobStatusPill: document.getElementById("careerJobStatusPill"),
    careerJobRoute: document.getElementById("careerJobRoute"),
    careerJobCompanies: document.getElementById("careerJobCompanies"),
    careerJobCargo: document.getElementById("careerJobCargo"),
    careerJobDistance: document.getElementById("careerJobDistance"),
    careerJobIncome: document.getElementById("careerJobIncome"),
    careerJobTimeRemaining: document.getElementById("careerJobTimeRemaining"),
    careerJobId: document.getElementById("careerJobId"),
    careerRecentJobsList: document.getElementById("careerRecentJobsList"),
    careerRecentJobsEmpty: document.getElementById("careerRecentJobsEmpty"),
    careerActivityList: document.getElementById("careerActivityList"),
    careerActivityEmpty: document.getElementById("careerActivityEmpty"),
    careerJobsTotalValue: document.getElementById("careerJobsTotalValue"),
    careerJobsTotalIncomeValue: document.getElementById("careerJobsTotalIncomeValue"),
    careerJobsAverageDistanceValue: document.getElementById("careerJobsAverageDistanceValue"),
    careerJobsSuccessRateValue: document.getElementById("careerJobsSuccessRateValue"),
    careerLiveRevenueValue: document.getElementById("careerLiveRevenueValue"),
    careerCostFuelValue: document.getElementById("careerCostFuelValue"),
    careerCostRepairValue: document.getElementById("careerCostRepairValue"),
    careerCostTollValue: document.getElementById("careerCostTollValue"),
    careerDriversOnlineValue: document.getElementById("careerDriversOnlineValue"),
    careerDriversRestingValue: document.getElementById("careerDriversRestingValue"),
    careerActiveTripValue: document.getElementById("careerActiveTripValue"),
    careerActiveTripSummary: document.getElementById("careerActiveTripSummary"),
    careerLogbookTable: document.getElementById("careerLogbookTable"),
    careerLogbookEmpty: document.getElementById("careerLogbookEmpty"),
    versionBtn: document.getElementById("versionBtn"),
    websiteBtn: document.getElementById("websiteBtn"),
    youtubeBtn: document.getElementById("youtubeBtn"),
    patreonBtn: document.getElementById("patreonBtn"),
    githubBtn: document.getElementById("githubBtn"),
    refreshBtn: document.getElementById("refreshBtn"),
    cloneBtn: document.getElementById("cloneProfileBtn"),
  };

  const isCompactShell = () => window.innerWidth < 900 || window.innerHeight < 600;
  const closeNavDrawer = () => {
    if (refs.appNavToggle) refs.appNavToggle.checked = false;
  };

  const careerText = {
    waiting: await t("career.status.awaiting_signal"),
    live: await t("career.status.sdk_live"),
    paused: await t("career.status.sdk_paused"),
    missingPlugin: await t("career.status.plugin_missing"),
    gameStopped: await t("career.status.game_stopped"),
  };
  const careerState = {
    gameRunning: false,
    pluginInstalled: false,
    bridgeConnected: false,
    paused: false,
    engineOn: false,
    activeGame: "ets2",
  };
  const uiText = {
    noProfile: await t("editor.no_profile"),
    noSave: await t("editor.no_save"),
    noCompany: await t("career.hero.no_company"),
    loadingProfile: await t("status_text.loading_profile"),
    loadingSave: await t("status_text.loading_save"),
    profileLoaded: await t("status_text.profile_loaded"),
    saveLoaded: await t("status_text.save_loaded"),
    profileError: await t("status_text.profile_error"),
    scanningProfiles: await t("status_text.scanning_profiles"),
    scanFailed: await t("status_text.scan_failed"),
    safeMode: await t("editor.safe_desc"),
    advancedMode: await t("editor.advanced_desc"),
    pluginOnline: await t("career.plugin.connected"),
    pluginOffline: await t("career.plugin.disconnected"),
    pluginInstalledDetail: await t("career.plugin.installed_detail"),
    pluginMissingDetail: await t("career.plugin.missing_detail"),
    bridgeOnline: await t("career.plugin.bridge_online"),
    bridgeOffline: await t("career.plugin.bridge_offline"),
    bridgeOnlineDetail: await t("career.plugin.bridge_online_detail"),
    bridgeOfflineDetail: await t("career.plugin.bridge_offline_detail"),
    engineOn: await t("career.status.engine_on"),
    engineOff: await t("career.status.engine_off"),
    saveSafetyIdle: await t("editor.safety.status.idle"),
    saveSafetyNoBackup: await t("editor.safety.backups.empty_summary"),
    saveSafetyNoSelection: await t("editor.safety.health.empty_summary"),
    saveSafetyPreviewEmpty: await t("editor.safety.restore.empty_body"),
    saveSafetyNoPreview: await t("editor.safety.restore.no_preview_status"),
    saveSafetyPreviewReady: await t("editor.safety.restore.ready_status"),
    saveSafetyRestoreConfirm: await t("editor.safety.restore.confirm"),
    recoveryLoading: await t("editor.recovery.loading"),
    recoveryNoScan: await t("editor.recovery.no_scan"),
    recoveryNotLoaded: await t("editor.recovery.not_loaded"),
    resetNoSaveHint: await t("editor.reset.no_save_hint"),
    resetReadyHint: await t("editor.reset.ready_hint"),
    resetUndoUnavailable: await t("editor.reset.undo_unavailable"),
    resetApplyLabel: await t("editor.reset.actions.apply"),
    resetUndoLabel: await t("editor.reset.actions.undo"),
    resetApplyBusy: await t("editor.reset.actions.applying"),
    resetUndoBusy: await t("editor.reset.actions.undo_running"),
    resetUndoConfirm: await t("editor.reset.undo_confirm"),
    resetInvalidLevel: await t("editor.reset.errors.invalid_level"),
    resetInvalidXp: await t("editor.reset.errors.invalid_xp"),
    resetInvalidMoney: await t("editor.reset.errors.invalid_money"),
    resetNoValues: await t("editor.reset.errors.no_values"),
    userLogsReady: await t("modals.user_logs.status.ready"),
    userLogsLoading: await t("modals.user_logs.status.loading"),
    userLogsEmpty: await t("modals.user_logs.empty"),
    userLogsClearConfirm: await t("modals.user_logs.confirm_clear"),
    ets2DataLocationReady: await t("modals.ets2_data_location.status.ready"),
    ets2DataLocationLoading: await t("modals.ets2_data_location.status.loading"),
    ets2DataLocationSaving: await t("modals.ets2_data_location.status.saving"),
    ets2DataLocationRescanning: await t("modals.ets2_data_location.status.rescanning"),
    ets2DataLocationUnknown: await t("modals.ets2_data_location.validation.unresolved"),
    ets2DataLocationLoadError: await t("toasts.ets2_data_location_load_error"),
  };
  const careerUi = {
    noActiveTrip: await t("career.dashboard.no_active_trip"),
    tripWaiting: await t("career.dashboard.trip_waiting"),
    noLogbook: await t("career.jobs_logbook.empty"),
    noActiveJob: await t("career.jobs.active.none"),
    jobActive: await t("career.jobs.active.status_active"),
    jobNone: await t("career.jobs.active.status_none"),
    noContracts: await t("career.orders.none"),
    noJobs: await t("career.jobs.none"),
    currentJob: await t("career.jobs.current"),
    progress: await t("career.jobs.progress"),
    refreshJobs: await t("career.jobs.refresh"),
    acceptJob: await t("career.jobs.accept"),
    acceptedJob: await t("career.jobs.accepted"),
    noFreight: await t("career.freight.none"),
    noDispatcherEvents: await t("career.dispatcher.no_events"),
    dispatcherPriorityHigh: await t("career.dispatcher.priority_high"),
    dispatcherPriorityMedium: await t("career.dispatcher.priority_medium"),
    joinCompanyButton: await t("career.onboarding.join_button"),
    totalStaff: await t("career.members.total_staff"),
    systemControlled: await t("career.settings.system_controlled"),
    modulesValue: await t("career.settings.modules_value"),
    activeContracts: await t("career.company.active_contracts"),
    companyValue: await t("career.statistics.company_value"),
    speeding: await t("career.statistics.speeding"),
    noData: await t("career.shared.none"),
    player: await t("career.shared.player"),
  };
  let careerOverview = null;
  let activeSaveHealthReport = null;
  let activeSaveBackups = [];
  let activeRestorePreview = null;
  let pendingSaveSafetyRefresh = null;
  let pendingSaveSafetyRetry = null;
  let activeSaveSafetyRefresh = null;
  let queuedSaveSafetyRefresh = null;
  let recoveryHasLoaded = false;
  let recoveryDataDirty = false;
  let recoveryLoading = false;
  let saveEditorLoadInProgress = false;
  let isApplyingResetValues = false;
  let isUndoRunning = false;
  let userLogsLoading = false;
  let userLogsExporting = false;
  let userLogsClearing = false;
  let activeUserLogsFilter = "all";
  let ets2DataLocationLoading = false;
  let ets2DataLocationChanging = false;
  let activeEts2DataLocation = null;
  let activeUndoStatus = {
    canUndo: false,
    lastUndoLabel: null,
    lastUndoTimestamp: null,
  };
  let careerOnboardingState = null;
  let cachedCompanyList = [];
  let cachedCompanyListAt = 0;
  const COMPANY_LIST_CACHE_MS = 15_000;
  let activeOnboardingTab = "join";
  let activeAuthTab = "login";
  let invalidPasswordAttempts = 0;
  let pendingRecoveryCodes = null;
  let lastStableActiveJob = null;
  let lastStableActiveJobAt = 0;
  const ACTIVE_JOB_EMPTY_DEBOUNCE_MS = 1500;
  const editorStageMeta = {
    coaches: {
      title: "coaches.title",
      summary: "coaches.raw_values",
    },
    truck: {
      title: "editor.stage.truck",
      summary: "editor.stage.truck_desc",
    },
    trailer: {
      title: "editor.stage.trailer",
      summary: "editor.stage.trailer_desc",
    },
    profile: {
      title: "editor.stage.profile",
      summary: "editor.stage.profile_desc",
    },
    settings: {
      title: "editor.stage.settings",
      summary: "editor.stage.settings_desc",
    },
  };
  const careerNavButtons = Array.from(document.querySelectorAll(".career-nav-btn"));

  const buildSectionFrame = async (eyebrowKey, titleKey, summaryKey, bodyMarkup) => `
    <div class="section-head">
      <div>
        <span class="eyebrow">${await t(eyebrowKey)}</span>
        <h2>${await t(titleKey)}</h2>
      </div>
      <p>${await t(summaryKey)}</p>
    </div>
    ${bodyMarkup}
  `;

  const isCareerModeActive = () => document.body.classList.contains("mode-career");

  const setCareerAuthGateVisible = (visible) => {
    if (!refs.careerAuthGate) return;
    refs.careerAuthGate.hidden = !visible;
  };

  const showCareerLoginView = () => {
    setCareerAuthGateVisible(true);
    if (refs.careerLoginView) refs.careerLoginView.hidden = false;
    if (refs.careerOnboardingView) refs.careerOnboardingView.hidden = true;
    setInlineError(refs.careerLoginError, "");
    setInlineError(refs.careerRegisterError, "");
    applyAuthTab(activeAuthTab);
  };

  const showCareerOnboardingView = () => {
    setCareerAuthGateVisible(true);
    if (refs.careerLoginView) refs.careerLoginView.hidden = true;
    if (refs.careerOnboardingView) refs.careerOnboardingView.hidden = false;
  };

  const hideCareerAuthGate = () => {
    setCareerAuthGateVisible(false);
    if (refs.careerLoginError) refs.careerLoginError.hidden = true;
    if (refs.careerRegisterError) refs.careerRegisterError.hidden = true;
    if (refs.careerCompanyCreateError) refs.careerCompanyCreateError.hidden = true;
    if (refs.careerAuthStatus) refs.careerAuthStatus.hidden = true;
  };

  const setCareerAuthStatus = (message) => {
    if (!refs.careerAuthStatus) return;
    if (!message) {
      refs.careerAuthStatus.hidden = true;
      refs.careerAuthStatus.textContent = "";
      return;
    }
    refs.careerAuthStatus.hidden = false;
    refs.careerAuthStatus.textContent = message;
  };

  const setInlineError = (element, message) => {
    if (!element) return;
    if (!message) {
      element.hidden = true;
      element.textContent = "";
      return;
    }
    element.hidden = false;
    element.textContent = message;
  };

  const setUserMenuOpen = (open) => {
    if (!refs.userMenuDropdown || !refs.userMenuBtn) return;
    const visible = Boolean(open);
    refs.userMenuDropdown.hidden = !visible;
    refs.userMenuBtn.setAttribute("aria-expanded", visible ? "true" : "false");
  };

  const toggleUserMenu = () => setUserMenuOpen(refs.userMenuDropdown?.hidden);

  const updateUserMenu = async () => {
    const user = window.careerAuthUser || null;
    const labelKey = user ? "career.user_menu.account" : "career.user_menu.login";
    if (refs.userMenuLabel) refs.userMenuLabel.textContent = await t(labelKey);

    if (refs.userMenuIdentity) {
      refs.userMenuIdentity.textContent = user ? (user.email || user.username || "-") : await t("career.user_menu.not_logged_in");
    }
    if (refs.userMenuRole) {
      refs.userMenuRole.textContent = user ? (user.role || "") : "";
    }

    if (refs.userMenuLogin) refs.userMenuLogin.hidden = Boolean(user);
    if (refs.userMenuLogout) refs.userMenuLogout.hidden = !Boolean(user);
    if (refs.userMenuAdmin) refs.userMenuAdmin.hidden = !(user && String(user.role || "").toLowerCase() === "admin");
  };

  const normalizeCompanySearch = (value) => String(value || "").trim().toLowerCase();

  const renderCompanyList = (companies, query) => {
    if (!refs.careerCompanyList || !refs.careerCompanyListEmpty) return;
    const q = normalizeCompanySearch(query);
    const filtered = companies.filter((company) => {
      if (!q) return true;
      return String(company.name || "").toLowerCase().includes(q);
    });

    refs.careerCompanyListEmpty.hidden = filtered.length > 0;
    refs.careerCompanyList.innerHTML = filtered.map((company) => `
      <div class="career-company-item">
        <strong>${escapeHtml(company.name || "-")}</strong>
        <p>${escapeHtml(`${company.location || "-"} | ${(company.game || company.jobType || "-")}`)}</p>
        <button class="table-action" type="button" data-career-company-join="${escapeHtml(String(company.id))}">${escapeHtml(careerUi.joinCompanyButton)}</button>
      </div>
    `).join("");
  };

  const loadCompanyList = async ({ force = false } = {}) => {
    const now = Date.now();
    if (!force && cachedCompanyList.length && now - cachedCompanyListAt < COMPANY_LIST_CACHE_MS) {
      return cachedCompanyList;
    }

    const companies = await invoke("company_list", { limit: 50 });
    cachedCompanyList = Array.isArray(companies) ? companies : [];
    cachedCompanyListAt = now;
    return cachedCompanyList;
  };

  const applyOnboardingTab = (tab) => {
    activeOnboardingTab = tab === "create" ? "create" : "join";
    if (refs.careerOnboardingJoinTab) refs.careerOnboardingJoinTab.classList.toggle("active", activeOnboardingTab === "join");
    if (refs.careerOnboardingCreateTab) refs.careerOnboardingCreateTab.classList.toggle("active", activeOnboardingTab === "create");
    if (refs.careerOnboardingJoinView) refs.careerOnboardingJoinView.hidden = activeOnboardingTab !== "join";
    if (refs.careerOnboardingCreateView) refs.careerOnboardingCreateView.hidden = activeOnboardingTab !== "create";
  };

  const applyAuthTab = (tab) => {
    activeAuthTab = tab === "register" ? "register" : "login";
    if (refs.careerAuthLoginTab) refs.careerAuthLoginTab.classList.toggle("active", activeAuthTab === "login");
    if (refs.careerAuthRegisterTab) refs.careerAuthRegisterTab.classList.toggle("active", activeAuthTab === "register");
    if (refs.careerAuthLoginPanel) refs.careerAuthLoginPanel.hidden = activeAuthTab !== "login";
    if (refs.careerAuthRegisterPanel) refs.careerAuthRegisterPanel.hidden = activeAuthTab !== "register";
    if (refs.careerAuthResetPanel) refs.careerAuthResetPanel.hidden = true;
    setInlineError(refs.careerResetError, "");
  };

  const showPasswordResetPanel = () => {
    if (refs.careerAuthLoginPanel) refs.careerAuthLoginPanel.hidden = true;
    if (refs.careerAuthRegisterPanel) refs.careerAuthRegisterPanel.hidden = true;
    if (refs.careerAuthResetPanel) refs.careerAuthResetPanel.hidden = false;
    setInlineError(refs.careerResetError, "");
    if (refs.careerResetEmail) refs.careerResetEmail.value = refs.careerLoginEmail?.value?.trim() || "";
    if (refs.careerResetRecoveryCode) refs.careerResetRecoveryCode.value = "";
    if (refs.careerResetNewPassword) refs.careerResetNewPassword.value = "";
    if (refs.careerResetPasswordConfirm) refs.careerResetPasswordConfirm.value = "";
  };

  const showLoginPanel = () => {
    applyAuthTab("login");
  };

  const readFileBase64 = async (input) => {
    const file = input?.files?.[0];
    if (!file) return { base64: null, mime: null };

    const buf = await file.arrayBuffer();
    const bytes = new Uint8Array(buf);
    let binary = "";
    const chunkSize = 0x2000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      const end = Math.min(i + chunkSize, bytes.length);
      let chunk = "";
      for (let j = i; j < end; j++) {
        chunk += String.fromCharCode(bytes[j]);
      }
      binary += chunk;
    }
    return {
      base64: btoa(binary),
      mime: file.type || null,
    };
  };

  const refreshCareerOnboardingGate = async () => {
    if (!isCareerModeActive()) {
      hideCareerAuthGate();
      return;
    }

    try {
      careerOnboardingState = await invoke("career_get_onboarding_state");
    } catch (error) {
      console.error("[career] onboarding state failed", error);
      showCareerLoginView();
      setCareerAuthStatus(await t("career.auth.state_failed"));
      return;
    }

    if (careerOnboardingState?.hasCompany) {
      hideCareerAuthGate();
      return;
    }

    if (!careerOnboardingState?.needsLogin) {
      try {
        window.careerAuthUser = await invoke("auth_get_current_user");
      } catch {
        window.careerAuthUser = null;
      }
    } else {
      window.careerAuthUser = null;
    }

    await updateUserMenu();

    if (refs.careerRoleBadge) {
      refs.careerRoleBadge.hidden = !careerOnboardingState?.hasCompany;
      refs.careerRoleBadge.textContent = careerOnboardingState?.isCompanyOwner ? await t("career.portal.role_owner") : await t("career.portal.role_member");
    }

    if (careerOnboardingState?.needsLogin) {
      showCareerLoginView();
      setCareerAuthStatus("");
      return;
    }

    if (careerOnboardingState?.needsCompany) {
      try {
        const currentCompany = await invoke("company_get_current");
        if (currentCompany) {
          hideCareerAuthGate();
          return;
        }
      } catch {}
      showCareerOnboardingView();
      setCareerAuthStatus("");
      applyOnboardingTab(activeOnboardingTab);
      const companies = await loadCompanyList({ force: false });
      renderCompanyList(companies, refs.careerCompanySearch?.value || "");
      return;
    }

    hideCareerAuthGate();
  };

  const buildDetailCards = (items, columns = "three-up") => `
    <div class="detail-grid ${columns}">
      ${items.map((item) => `
        <article class="detail-card">
          <span>${item.label}</span>
          <strong>${item.value}</strong>
          ${item.copy ? `<p>${item.copy}</p>` : ""}
        </article>
      `).join("")}
    </div>
  `;
  const jobStatusClass = (status) => {
    const normalized = String(status || "").toLowerCase();
    if (normalized === "active") return "active";
    if (normalized === "completed") return "completed";
    if (normalized === "aborted" || normalized === "cancelled" || normalized === "canceled") return "cancelled";
    return "unknown";
  };
  const renderLogbookRows = (jobs) => jobs.slice(0, 40).map((job, index) => {
    const started = formatDateTime(job.startedAtUtc);
    const game = String(careerState.activeGame || lastSelectedGame || "ets2").toUpperCase();
    const route = `${job.originCity || "--"} -> ${job.destinationCity || "--"}`;
    const statusLabel = humanizeToken(job.status);
    const statusClass = jobStatusClass(job.status);

    return `
      <div class="table-row career-logbook-row" data-job-id="${escapeHtml(job.jobId || "")}">
        <span class="cell cell-index">${String(index + 1).padStart(2, "0")}</span>
        <span class="cell cell-date">${escapeHtml(started)}</span>
        <span class="cell cell-game">${escapeHtml(game)}</span>
        <span class="cell cell-cargo">${escapeHtml(job.cargo || careerUi.noData)}</span>
        <span class="cell cell-route">${escapeHtml(route)}</span>
        <span class="cell cell-distance">${escapeHtml(formatDistance(job.plannedDistanceKm || 0))}</span>
        <span class="cell cell-income">${escapeHtml(formatCurrency(job.income ?? 0))}</span>
        <span class="cell cell-status"><span class="status-badge status-${statusClass}">${escapeHtml(statusLabel)}</span></span>
      </div>
    `;
  }).join("");

  const renderTripLogbookRows = (trips) => trips.slice(0, 40).map((trip) => {
    const startedAt =
      trip?.startedAtUtc ??
      trip?.startedAt ??
      trip?.startedUtc ??
      trip?.timestampUtc ??
      trip?.timestamp ??
      null;
    const started = formatDateTime(startedAt);
    const origin = trip?.origin ?? trip?.originCity ?? "--";
    const destination = trip?.destination ?? trip?.destinationCity ?? "--";
    const distanceKmRaw = trip?.distanceKm ?? trip?.distance_km ?? trip?.distance ?? null;
    const distanceKm = distanceKmRaw === null || distanceKmRaw === undefined ? null : Number(distanceKmRaw);

    return `
      <div class="table-row career-tripbook-row">
        <span class="cell cell-date">${escapeHtml(started)}</span>
        <span class="cell cell-origin">${escapeHtml(origin)}</span>
        <span class="cell cell-destination">${escapeHtml(destination)}</span>
        <span class="cell cell-distance">${escapeHtml(distanceKm === null || Number.isNaN(distanceKm) ? "-" : formatDistance(distanceKm))}</span>
      </div>
    `;
  }).join("");

  const renderCareerLogbook = () => {
    if (!refs.careerLogbookTable || !refs.careerLogbookEmpty) return;
    const jobs = careerOverview?.recentJobs || [];

    refs.careerLogbookEmpty.hidden = jobs.length > 0;
    refs.careerLogbookEmpty.textContent = careerUi.noLogbook;
    refs.careerLogbookTable.innerHTML = renderLogbookRows(jobs);
  };
  const renderActiveJobCard = () => {
    if (!refs.careerJobRoute || !refs.careerJobCompanies || !refs.careerJobCargo) return;
    const now = Date.now();
    const incoming = careerOverview?.activeJob || null;

    if (incoming) {
      lastStableActiveJob = incoming;
      lastStableActiveJobAt = now;
    } else if (!careerState.bridgeConnected) {
      lastStableActiveJob = null;
      lastStableActiveJobAt = 0;
    }

    const useStable =
      !incoming &&
      careerState.bridgeConnected &&
      lastStableActiveJob &&
      now - lastStableActiveJobAt < ACTIVE_JOB_EMPTY_DEBOUNCE_MS;

    const job = incoming || (useStable ? lastStableActiveJob : null);

    if (refs.careerJobCard) refs.careerJobCard.classList.toggle("is-stale", Boolean(useStable));

    if (!job) {
      if (refs.careerJobStatusPill) refs.careerJobStatusPill.textContent = careerUi.jobNone;
      refs.careerJobRoute.textContent = careerUi.noActiveJob;
      refs.careerJobCompanies.textContent = "";
      if (refs.careerJobCargo) refs.careerJobCargo.textContent = "-";
      if (refs.careerJobDistance) refs.careerJobDistance.textContent = "-";
      if (refs.careerJobIncome) refs.careerJobIncome.textContent = "-";
      if (refs.careerJobTimeRemaining) refs.careerJobTimeRemaining.textContent = "-";
      if (refs.careerJobId) refs.careerJobId.textContent = "-";
      return;
    }

    if (refs.careerJobStatusPill) refs.careerJobStatusPill.textContent = careerUi.jobActive;
    refs.careerJobRoute.textContent = `${job.originCity || careerUi.noData} -> ${job.destinationCity || careerUi.noData}`;
    refs.careerJobCompanies.textContent = `${job.sourceCompany || careerUi.noData} -> ${job.destinationCompany || careerUi.noData}`;
    if (refs.careerJobCargo) refs.careerJobCargo.textContent = job.cargo || careerUi.noData;
    if (refs.careerJobDistance) refs.careerJobDistance.textContent = formatDistance(job.plannedDistanceKm || 0);
    if (refs.careerJobIncome) refs.careerJobIncome.textContent = formatCurrency(job.income ?? 0);

    const remainingMin = typeof job.remainingTimeMin === "number" ? Math.max(0, job.remainingTimeMin) : null;
    if (refs.careerJobTimeRemaining) {
      refs.careerJobTimeRemaining.textContent = remainingMin === null ? "-" : formatDurationCompact(remainingMin * 60);
    }
    if (refs.careerJobId) refs.careerJobId.textContent = job.jobId || "-";
  };

  const renderRecentJobs = () => {
    if (!refs.careerRecentJobsList || !refs.careerRecentJobsEmpty) return;
    const jobs = careerOverview?.recentJobs || [];

    refs.careerRecentJobsEmpty.hidden = jobs.length > 0;
    refs.careerRecentJobsEmpty.textContent = careerUi.noLogbook;
    refs.careerRecentJobsList.innerHTML = jobs.slice(0, 6).map((job) => `
      <div class="job-history-item">
        <span class="job-metric-label">${escapeHtml(formatDateTime(job.startedAtUtc))}</span>
        <strong>${escapeHtml(`${job.originCity || "--"} -> ${job.destinationCity || "--"}`)}</strong>
        <p>${escapeHtml(`${job.cargo || careerUi.noData} | ${formatDistance(job.plannedDistanceKm || 0)} | ${formatCurrency(job.income ?? 0)} | ${humanizeToken(job.status)}`)}</p>
      </div>
    `).join("");
  };

  const getDispatcherEventTimestampMs = (event) => {
    const raw =
      event?.atUtc ??
      event?.at ??
      event?.timestampUtc ??
      event?.timestamp ??
      event?.createdAtUtc ??
      event?.createdAt ??
      event?.occurredAtUtc ??
      event?.occurredAt ??
      null;
    if (!raw) return null;
    const date = new Date(raw);
    const ms = date.getTime();
    return Number.isNaN(ms) ? null : ms;
  };

  const renderCareerActivityFeed = () => {
    if (!refs.careerActivityList || !refs.careerActivityEmpty) return;
    const events = Array.isArray(careerOverview?.dispatcherEvents) ? careerOverview.dispatcherEvents : [];
    const limit = 8;

    let display = events.slice();
    const hasTimestamps = display.some((event) => getDispatcherEventTimestampMs(event) !== null);
    if (hasTimestamps) {
      display.sort((a, b) => (getDispatcherEventTimestampMs(b) ?? 0) - (getDispatcherEventTimestampMs(a) ?? 0));
    }
    display = display.slice(0, limit);

    refs.careerActivityEmpty.hidden = display.length > 0;
    refs.careerActivityList.hidden = display.length === 0;
    refs.careerActivityEmpty.textContent = careerUi.noDispatcherEvents;

    refs.careerActivityList.innerHTML = display.map((event) => {
      const severity = String(event?.severity ?? "medium").toLowerCase();
      const severityClass = severity === "high" ? "high" : severity === "medium" ? "medium" : "medium";
      const severityLabel = severityClass === "high" ? careerUi.dispatcherPriorityHigh : careerUi.dispatcherPriorityMedium;
      const timeRaw =
        event?.atUtc ??
        event?.at ??
        event?.timestampUtc ??
        event?.timestamp ??
        event?.createdAtUtc ??
        event?.createdAt ??
        event?.occurredAtUtc ??
        event?.occurredAt ??
        null;
      const timeText = timeRaw ? formatDateTime(timeRaw) : "";

      return `
        <article class="career-activity-item">
          <div class="career-activity-head">
            <span class="career-activity-priority priority ${escapeHtml(severityClass)}">${escapeHtml(severityLabel)}</span>
            ${timeText ? `<span class="career-activity-time muted">${escapeHtml(timeText)}</span>` : ""}
          </div>
          <strong class="career-activity-title">${escapeHtml(event?.title || careerUi.noData)}</strong>
          ${event?.impact ? `<p class="career-activity-impact">${escapeHtml(event.impact)}</p>` : ""}
        </article>
      `;
    }).join("");
  };

  const renderCareerDetailPanel = async (panel) => {
    const overview = careerOverview;
    const levelTable = await loadLevelTable();
    const fallbackCompanyName = refs.profileNameDisplay?.textContent?.trim() || uiText.noCompany;
    const companyName = overview?.economy?.companyName || fallbackCompanyName;
    const money = overview?.bank?.cashBalance ?? Number(window.currentProfileData?.money ?? 0);
    const xp = overview?.reputation?.xpPoints ?? Number(window.currentProfileData?.xp ?? 0);
    const level = xp !== null && xp !== undefined
      ? deriveLevel(xp, levelTable)
      : (overview?.reputation?.level ?? 0);
    const staff = overview?.employees || [];
    const totalSalary = staff.reduce((sum, member) => sum + Number(member.salary ?? 0), 0);
    const leadDriver = staff.find((member) => String(member.role).toLowerCase() === "driver") || staff[0] || null;
    const employeeOverview = overview?.employeeOverview || {
      total: staff.length,
      onDuty: 0,
      resting: 0,
      dispatchers: 0,
    };
    const fleetAssets = overview?.fleet || [];
    const fleetOverview = overview?.fleetOverview || {
      trucks: window.allTrucks?.length || 0,
      trailers: window.allTrailers?.length || 0,
      playerCondition: 0,
    };
    const contractRows = (overview?.contracts || []).filter((contract) => contract.active);
    const jobs = overview?.jobs || [];
    const currentJob = overview?.currentJob || null;
    const freightOffers = overview?.freightOffers || [];
    const dispatcherEvents = overview?.dispatcherEvents || [];
    const companyConditions = overview?.companyConditions || [];
    const countryPaymentLevels = overview?.countryPaymentLevels || [];
    const trips = overview?.recentTrips || [];
    const dashboard = overview?.dashboard || {
      fuelCost: 0,
      repairCost: 0,
      tollCost: 0,
      driversOnline: 0,
      driversResting: 0,
    };
    const statistics = overview?.statistics || {
      totalIncome: 0,
      totalKilometers: 0,
      speedingEvents: 0,
      companyValue: money,
    };

    switch (panel) {
      case "members":
        return buildSectionFrame(
          "career.nav.members",
          "career.members.title",
          "career.members.summary",
          buildDetailCards([
            {
              label: await t("career.members.lead_driver"),
              value: leadDriver?.name || careerUi.noData,
              copy: leadDriver ? `${humanizeToken(leadDriver.status)} | ${formatCurrency(leadDriver.salary)}` : "",
            },
            {
              label: await t("career.members.dispatchers"),
              value: String(employeeOverview.dispatchers ?? 0).padStart(2, "0"),
              copy: formatCurrency(
                staff
                  .filter((member) => String(member.role).toLowerCase() === "dispatcher")
                  .reduce((sum, member) => sum + Number(member.salary ?? 0), 0)
              ),
            },
            {
              label: careerUi.totalStaff,
              value: String(employeeOverview.total ?? staff.length).padStart(2, "0"),
              copy: formatCurrency(totalSalary),
            },
          ])
        );
      case "orders":
        return buildSectionFrame(
          "career.nav.orders",
          "career.orders.title",
          "career.orders.summary",
          `
            <div class="filters-row">
              <button class="table-action" data-career-action="generate-jobs">${careerUi.refreshJobs}</button>
            </div>
            <div class="detail-grid">
              <article class="detail-card">
                <span>${careerUi.currentJob}</span>
                <strong>${escapeHtml(currentJob ? `${currentJob.source} - ${currentJob.destination}` : careerUi.noJobs)}</strong>
                <p>${escapeHtml(currentJob
                  ? `${currentJob.companyName || careerUi.noData} | ${formatRatePerKm(currentJob.pricePerKm)} | ${formatDistance(currentJob.progressKm)} / ${formatDistance(currentJob.distanceKm)}`
                  : careerUi.tripWaiting)}</p>
              </article>
            </div>
            <div class="table-shell career-orders-table">
              <div class="table-row table-head">
                <span>${await t("career.orders.origin")}</span>
                <span>${await t("career.orders.destination")}</span>
                <span>${await t("career.orders.company")}</span>
                <span>${await t("career.orders.cargo")}</span>
                <span>${await t("career.orders.rate_per_km")}</span>
                <span>${await t("career.orders.payout")}</span>
                <span>${careerUi.progress}</span>
                <span>${await t("career.freight.accept")}</span>
              </div>
              ${(jobs.length ? jobs : [null]).map((job) => job
                ? `
                  <div class="table-row">
                    <span>${escapeHtml(job.source)}</span>
                    <span>${escapeHtml(job.destination)}</span>
                    <span>${escapeHtml(`${job.companyName || careerUi.noData} (${job.originCountryCode || "--"} -> ${job.destinationCountryCode || "--"})`)}</span>
                    <span>${escapeHtml(job.cargo)}</span>
                    <span>${escapeHtml(formatRatePerKm(job.pricePerKm))}</span>
                    <span>${escapeHtml(formatCurrency(job.estimatedPayout))}</span>
                    <span>${escapeHtml(`${formatDistance(job.progressKm)} / ${formatDistance(job.distanceKm)}`)}</span>
                    <button
                      class="table-action"
                      data-career-action="accept-job"
                      data-job-id="${escapeHtml(job.id)}"
                      ${job.accepted ? "disabled" : ""}
                    >
                      ${job.accepted ? careerUi.acceptedJob : careerUi.acceptJob}
                    </button>
                  </div>
                `
                : `
                  <div class="table-row">
                    <span>${escapeHtml(careerUi.noJobs)}</span>
                    <span>-</span>
                    <span>-</span>
                    <span>-</span>
                    <span>-</span>
                    <span>-</span>
                    <span>-</span>
                    <button class="table-action" disabled>${careerUi.acceptJob}</button>
                  </div>
                `).join("")}
            </div>
          `
        );
      case "logbook":
        return buildSectionFrame(
          "career.nav.logbook",
          "career.logbook.title",
          "career.logbook.summary",
          `
            <div class="table-shell career-tripbook-table">
              <div class="table-row table-head career-tripbook-head">
                <span>${await t("career.logbook.started")}</span>
                <span>${await t("career.orders.origin")}</span>
                <span>${await t("career.orders.destination")}</span>
                <span>${await t("career.logbook.distance")}</span>
              </div>
              ${trips.length ? renderTripLogbookRows(trips) : `<p class="career-logbook-empty">${escapeHtml(careerUi.noLogbook)}</p>`}
            </div>
          `
        );
      case "freight":
        {
          const freightAcceptLabel = await t("career.freight.accept");
          return buildSectionFrame(
            "career.nav.freight",
            "career.freight.title",
            "career.freight.summary",
            `
            <div class="filters-row">
              <span class="filter-chip">${await t("career.freight.filters_distance")}</span>
              <span class="filter-chip">${await t("career.freight.filters_profit")}</span>
              <span class="filter-chip">${await t("career.freight.filters_risk")}</span>
              <span class="filter-chip">${await t("career.freight.filters_time")}</span>
            </div>
            <div class="detail-grid three-up">
              <div class="detail-card" style="grid-column: span 2;">
                <div class="table-shell">
                  <div class="table-row table-head">
                    <span>${await t("career.freight.route")}</span>
                    <span>${await t("career.freight.revenue")}</span>
                    <span>${await t("career.freight.cost_breakdown")}</span>
                    <span>${freightAcceptLabel}</span>
                  </div>
                  ${(freightOffers.length ? freightOffers : [null]).slice(0, 3).map((offer) => offer
                    ? `
                      <div class="table-row">
                        <span>${escapeHtml(`${offer.origin} - ${offer.destination}`)}</span>
                        <span>${escapeHtml(formatCurrency(offer.payout))}</span>
                        <span>${escapeHtml(`${humanizeToken(offer.risk)} | ${offer.etaHours}h`)}</span>
                        <button class="table-action" disabled>${freightAcceptLabel}</button>
                      </div>
                    `
                    : `
                      <div class="table-row">
                        <span>${escapeHtml(careerUi.noFreight)}</span>
                        <span>-</span>
                        <span>-</span>
                        <button class="table-action" disabled>${freightAcceptLabel}</button>
                      </div>
                    `).join("")}
                </div>
              </div>
              <div class="map-preview"><div class="map-grid"><span></span></div></div>
            </div>
          `
          );
        }
      case "dispatcher":
        {
          const eventCards = [];
          for (const event of dispatcherEvents.slice(0, 3)) {
            eventCards.push({
              label: await t(event.severity === "high" ? "career.dispatcher.priority_high" : "career.dispatcher.priority_medium"),
              value: event.title,
              copy: event.impact,
            });
          }
          const dispatcherInsights = buildDetailCards(
            eventCards.length
              ? eventCards
              : [{ label: await t("career.dispatcher.priority_medium"), value: careerUi.noDispatcherEvents, copy: careerUi.tripWaiting }]
          );
          const dispatcherJobsTitle = await t("career.dispatcher.pricing_snapshot");
          const dispatcherConditionsTitle = await t("career.dispatcher.company_conditions");
          const dispatcherCountriesTitle = await t("career.dispatcher.country_levels");
          const dispatcherNoCompanies = await t("career.dispatcher.no_company_conditions");
          const dispatcherNoCountries = await t("career.dispatcher.no_country_levels");
        return buildSectionFrame(
          "career.nav.dispatcher",
          "career.dispatcher.title",
          "career.dispatcher.summary",
          `
            ${dispatcherInsights}
            <div class="table-shell career-dispatcher-jobs">
              <div class="table-row table-head">
                <span>${dispatcherJobsTitle}</span>
                <span>${await t("career.orders.company")}</span>
                <span>${await t("career.orders.rate_per_km")}</span>
                <span>${await t("career.dispatcher.customer_multiplier")}</span>
                <span>${await t("career.dispatcher.reputation_factor")}</span>
              </div>
              ${(jobs.length ? jobs : [null]).slice(0, 6).map((job) => job
                ? `
                  <div class="table-row">
                    <span>${escapeHtml(`${job.source} -> ${job.destination} (${job.originCountryCode} -> ${job.destinationCountryCode})`)}</span>
                    <span>${escapeHtml(`${job.companyName || careerUi.noData} | ${humanizeToken(job.companyPaymentTier)}`)}</span>
                    <span>${escapeHtml(formatRatePerKm(job.pricePerKm))}</span>
                    <span>${escapeHtml(formatMultiplier(job.customerMultiplier))}</span>
                    <span>${escapeHtml(`${job.companyReputation} | ${formatMultiplier(job.companyReputationMultiplier)}`)}</span>
                  </div>
                `
                : `
                  <div class="table-row">
                    <span>${escapeHtml(careerUi.noJobs)}</span>
                    <span>-</span>
                    <span>-</span>
                    <span>-</span>
                    <span>-</span>
                  </div>
                `).join("")}
            </div>
            <div class="table-shell career-dispatcher-companies">
              <div class="table-row table-head">
                <span>${dispatcherConditionsTitle}</span>
                <span>${await t("career.dispatcher.payment_tier")}</span>
                <span>${await t("career.dispatcher.payment_multiplier")}</span>
                <span>${await t("career.dispatcher.customer_multiplier")}</span>
                <span>${await t("career.dispatcher.reputation_factor")}</span>
                <span>${await t("career.dispatcher.cargo_focus")}</span>
              </div>
              ${(companyConditions.length ? companyConditions : [null]).slice(0, 10).map((condition) => condition
                ? `
                  <div class="table-row">
                    <span>${escapeHtml(`${condition.companyName} (${condition.homeCountryCode || "--"})`)}</span>
                    <span>${escapeHtml(humanizeToken(condition.paymentTier))}</span>
                    <span>${escapeHtml(formatMultiplier(condition.paymentMultiplier))}</span>
                    <span>${escapeHtml(formatMultiplier(condition.customerMultiplier))}</span>
                    <span>${escapeHtml(`${condition.reputation} | ${formatMultiplier(condition.reputationMultiplier)}`)}</span>
                    <span>${escapeHtml(condition.cargoFocus || "-")}</span>
                  </div>
                `
                : `
                  <div class="table-row">
                    <span>${escapeHtml(dispatcherNoCompanies)}</span>
                    <span>-</span>
                    <span>-</span>
                    <span>-</span>
                    <span>-</span>
                    <span>-</span>
                  </div>
                `).join("")}
            </div>
            <div class="table-shell career-dispatcher-countries">
              <div class="table-row table-head">
                <span>${dispatcherCountriesTitle}</span>
                <span>${await t("career.dispatcher.country_multiplier")}</span>
                <span>${await t("career.dispatcher.country_code")}</span>
              </div>
              ${(countryPaymentLevels.length ? countryPaymentLevels : [null]).slice(0, 8).map((country) => country
                ? `
                  <div class="table-row">
                    <span>${escapeHtml(country.countryName)}</span>
                    <span>${escapeHtml(formatMultiplier(country.paymentMultiplier))}</span>
                    <span>${escapeHtml(country.countryCode)}</span>
                  </div>
                `
                : `
                  <div class="table-row">
                    <span>${escapeHtml(dispatcherNoCountries)}</span>
                    <span>-</span>
                    <span>-</span>
                  </div>
                `).join("")}
            </div>
          `
        );
        }
      case "livemap":
        return buildSectionFrame(
          "career.nav.livemap",
          "career.livemap.title",
          "career.livemap.summary",
          `
            <div class="detail-grid three-up">
              <div class="map-preview" style="grid-column: span 2;"><div class="map-grid"><span></span></div></div>
              <div class="detail-grid">
                <article class="detail-card">
                  <span>${await t("career.livemap.tracking")}</span>
                  <strong>${escapeHtml(careerOverview?.activeTrip ? `${careerOverview.activeTrip.origin} - ${careerOverview.activeTrip.destination}` : careerUi.noActiveTrip)}</strong>
                  <p>${escapeHtml(careerOverview?.activeTrip ? `${formatDistance(careerOverview.activeTrip.distanceKm)} | ${formatDurationCompact(careerOverview.activeTrip.durationSeconds)}` : careerUi.tripWaiting)}</p>
                </article>
                <article class="detail-card">
                  <span>${await t("career.livemap.convoy_status")}</span>
                  <strong>${escapeHtml(careerState.bridgeConnected ? uiText.bridgeOnline : uiText.bridgeOffline)}</strong>
                  <p>${escapeHtml(careerState.bridgeConnected ? careerText.live : careerText.waiting)}</p>
                </article>
              </div>
            </div>
          `
        );
      case "fleet":
        return buildSectionFrame(
          "career.nav.fleet",
          "career.fleet.title",
          "career.fleet.summary",
          `
            <div class="table-shell">
              <div class="table-row table-head">
                <span>${await t("career.fleet.truck")}</span>
                <span>${await t("career.fleet.condition")}</span>
                <span>${await t("career.fleet.assigned_driver")}</span>
                <span>${await t("career.fleet.maintenance")}</span>
              </div>
              ${(fleetAssets.length ? fleetAssets : [null]).slice(0, 4).map((asset) => asset
                ? `
                  <div class="table-row">
                    <span>${escapeHtml(`${asset.brand} ${asset.model}`)}</span>
                    <span>${escapeHtml(`${formatTelemetryNumber(asset.conditionPercent, 0)}%`)}</span>
                    <span>${escapeHtml(asset.status === "player" ? careerUi.player : humanizeToken(asset.status))}</span>
                    <span>${escapeHtml(formatDistance(asset.serviceDueKm))}</span>
                  </div>
                `
                : `
                  <div class="table-row">
                    <span>${escapeHtml(careerUi.noData)}</span>
                    <span>-</span>
                    <span>-</span>
                    <span>-</span>
                  </div>
                `).join("")}
            </div>
          `
        );
      case "balance":
        return buildSectionFrame(
          "career.nav.balance",
          "career.balance.title",
          "career.balance.summary",
          `
            ${buildDetailCards([
              { label: await t("career.balance.cash_balance"), value: formatCurrency(money), copy: companyName },
              { label: await t("career.balance.fuel"), value: formatCurrency(dashboard.fuelCost) },
              { label: await t("career.balance.repairs"), value: formatCurrency(dashboard.repairCost) },
              { label: await t("career.balance.salaries"), value: formatCurrency(totalSalary) },
            ], "four-up")}
            <div class="finance-chart"><span></span></div>
          `
        );
      case "insurance":
        return buildSectionFrame(
          "career.nav.insurance",
          "career.insurance.title",
          "career.insurance.summary",
          `
            <div class="detail-grid three-up">
              <article class="plan-card"><span>${await t("career.insurance.basic")}</span><strong>EUR 280 / month</strong><p>${await t("career.insurance.feature_damage")}</p></article>
              <article class="plan-card featured"><span>${await t("career.insurance.basic_pro")}</span><strong>${await t("ui.monthly_price", { amount: 520 })}</strong><p>${await t("career.insurance.feature_repair")}</p></article>
              <article class="plan-card"><span>${await t("career.insurance.supporter")}</span><strong>Invite only</strong><p>${await t("career.insurance.feature_bonus")}</p></article>
            </div>
          `
        );
      case "statistics":
        return buildSectionFrame(
          "career.nav.statistics",
          "career.statistics.title",
          "career.statistics.summary",
          buildDetailCards([
            { label: await t("career.statistics.profit"), value: formatCurrency(statistics.totalIncome) },
            { label: await t("career.statistics.kilometers"), value: formatDistance(statistics.totalKilometers) },
            { label: careerUi.speeding, value: String(statistics.speedingEvents ?? 0) },
            { label: careerUi.companyValue, value: formatCurrency(statistics.companyValue ?? 0) },
          ], "four-up")
        );
      case "achievements":
        return buildSectionFrame(
          "career.nav.achievements",
          "career.achievements.title",
          "career.achievements.summary",
          buildDetailCards([
            { label: await t("career.achievements.level"), value: String(level) },
            { label: await t("career.achievements.xp"), value: formatTelemetryNumber(xp, 0) },
            { label: await t("career.achievements.reputation"), value: overview?.reputation?.label || `L${level}` },
          ])
        );
      case "company":
        return buildSectionFrame(
          "career.nav.company",
          "career.company.title",
          "career.company.summary",
          buildDetailCards([
            { label: await t("career.company.headquarters"), value: companyName },
            { label: await t("career.company.staff_capacity"), value: String(employeeOverview.total ?? 0) },
            { label: careerUi.activeContracts, value: String(contractRows.length) },
          ])
        );
      case "store":
        return buildSectionFrame(
          "career.nav.store",
          "career.store.title",
          "career.store.summary",
          buildDetailCards([
            { label: await t("career.store.phone"), value: await t("ui.store_phone"), copy: await t("career.store.efficiency_bonus") },
            { label: await t("career.store.care"), value: await t("ui.store_care"), copy: await t("career.store.comfort_bonus") },
            { label: await t("career.store.food"), value: await t("ui.store_food"), copy: await t("career.store.fatigue_bonus") },
            { label: await t("career.store.accessories"), value: await t("ui.store_accessories"), copy: await t("career.store.efficiency_bonus") },
          ], "four-up")
        );
      case "plugin":
        return buildSectionFrame(
          "career.nav.plugin",
          "career.plugin.title",
          "career.plugin.summary",
          `
            <div class="detail-grid three-up">
              <article class="detail-card">
                <span>${await t("career.plugin.auto_detect")}</span>
                <strong>ETS2 / ATS</strong>
                <p>${await t("career.plugin.install_help")}</p>
              </article>
              <article class="detail-card">
                <span>${await t("career.plugin.status_label")}</span>
                <strong id="careerPluginStatusValue">${uiText.pluginOffline}</strong>
                <p id="careerPluginDetailValue">${uiText.pluginMissingDetail}</p>
              </article>
              <article class="detail-card">
                <span>${await t("career.status.sdk_connected")}</span>
                <strong id="careerBridgeStatusValue">${uiText.bridgeOffline}</strong>
                <p id="careerBridgeDetailValue">${uiText.bridgeOfflineDetail}</p>
              </article>
            </div>
          `
        );
      case "account":
        {
          let accountOverview = null;
          try {
            accountOverview = await invoke("auth_get_account_overview");
          } catch (error) {
            console.error("[career] account overview failed", error);
          }

          const user = accountOverview?.user || null;
          if (!user) {
            return buildSectionFrame(
              "career.nav.account",
              "career.account.title",
              "career.account.summary",
              `<p class="career-account-empty muted">${escapeHtml(await t("career.account.not_logged_in"))}</p>`
            );
          }

          const currentSessionId = accountOverview?.currentSessionId ?? null;
          const sessions = Array.isArray(accountOverview?.sessions) ? accountOverview.sessions : [];
          const sessionsMarkup = sessions.length
            ? `
              <div class="table-shell career-account-sessions">
                <div class="table-row table-head">
                  <span>${await t("career.account.sessions.created_at")}</span>
                  <span>${await t("career.account.sessions.last_used_at")}</span>
                  <span>${await t("career.account.sessions.expires_at")}</span>
                  <span>${await t("career.account.sessions.current")}</span>
                </div>
                <div class="table-scroll">
                  ${sessions.map((session) => {
                    const isCurrent = currentSessionId !== null && session.id === currentSessionId;
                    const createdAt = formatDateTime(session.createdAt);
                    const lastUsedAt = session.lastUsedAt ? formatDateTime(session.lastUsedAt) : "-";
                    const expiresAt = session.expiresAt ? formatDateTime(session.expiresAt) : "-";
                    return `
                      <div class="table-row ${isCurrent ? "is-current" : ""}">
                        <span>${escapeHtml(createdAt)}</span>
                        <span>${escapeHtml(lastUsedAt)}</span>
                        <span>${escapeHtml(expiresAt)}</span>
                        <span>${isCurrent ? "âœ“" : ""}</span>
                      </div>
                    `;
                  }).join("")}
                </div>
              </div>
            `
            : `<p class="muted">${escapeHtml(await t("career.account.sessions.empty"))}</p>`;

          const codesToShow = pendingRecoveryCodes;
          pendingRecoveryCodes = null;
          const recoveryCodesMarkup = codesToShow && codesToShow.length
            ? `
              <div class="career-account-codes panel-surface">
                <div class="panel-head compact">
                  <div>
                    <span class="eyebrow">${await t("career.account.recovery_codes.eyebrow")}</span>
                    <h3>${await t("career.account.recovery_codes.generated_title")}</h3>
                  </div>
                </div>
                <ul class="career-account-code-list">
                  ${codesToShow.map((code) => `<li><code>${escapeHtml(code)}</code></li>`).join("")}
                </ul>
                <p class="muted">${escapeHtml(await t("career.account.recovery_codes.generated_hint"))}</p>
              </div>
            `
            : "";

          const unusedRecoveryCodes = Number(accountOverview?.unusedRecoveryCodes ?? 0);
          const mau = accountOverview?.mau || {};
          const mauMonth = String(mau.yearMonth || "");
          const installationActive = Boolean(mau.installationActive);
          const currentAccountActive = Boolean(mau.currentAccountActive);
          const activeAccounts = Number(mau.activeAccounts ?? 0);

          return buildSectionFrame(
            "career.nav.account",
            "career.account.title",
            "career.account.summary",
            `
              ${buildDetailCards([
                { label: await t("career.account.fields.username"), value: escapeHtml(user.username || "-") },
                { label: await t("career.account.fields.email"), value: escapeHtml(user.email || "-") },
                { label: await t("career.account.fields.role"), value: escapeHtml(user.role || "-") },
              ])}

              <div class="divider"></div>

              <div class="detail-grid three-up">
                <article class="detail-card">
                  <span>${await t("career.account.mau.month")}</span>
                  <strong>${escapeHtml(mauMonth || "-")}</strong>
                </article>
                <article class="detail-card">
                  <span>${await t("career.account.mau.installation")}</span>
                  <strong>${installationActive ? await t("career.account.mau.active") : await t("career.account.mau.inactive")}</strong>
                </article>
                <article class="detail-card">
                  <span>${await t("career.account.mau.accounts")}</span>
                  <strong>${escapeHtml(String(activeAccounts).padStart(2, "0"))}</strong>
                  <p>${escapeHtml(currentAccountActive ? await t("career.account.mau.current_active") : await t("career.account.mau.current_inactive"))}</p>
                </article>
              </div>

              <div class="divider"></div>

              <div class="career-account-actions">
                <div class="career-account-action-row">
                  <span>${await t("career.account.recovery_codes.unused")}</span>
                  <strong>${String(unusedRecoveryCodes)}</strong>
                </div>
                <button class="table-action" type="button" data-career-action="generate-recovery-codes">${await t("career.account.recovery_codes.generate_button")}</button>
              </div>

              ${recoveryCodesMarkup}

              <div class="divider"></div>

              <div class="panel-subhead">
                <span class="card-label">${await t("career.account.sessions.title")}</span>
                <span class="card-hint">${await t("career.account.sessions.hint")}</span>
              </div>
              ${sessionsMarkup}
            `
          );
        }
      case "admin_db":
        {
          let overview = null;
          let errorText = "";
          try {
            overview = await invoke("auth_admin_get_db_overview");
          } catch (error) {
            errorText = await resolveAuthErrorMessage(error);
            console.error("[admin_db] load failed", error);
          }

          if (!overview) {
            return buildSectionFrame(
              "career.admin_db.eyebrow",
              "career.admin_db.title",
              "career.admin_db.summary",
              `<p class="career-account-empty muted">${escapeHtml(errorText || await t("career.admin_db.load_failed"))}</p>`
            );
          }

          const users = Array.isArray(overview.users) ? overview.users : [];
          const usersMarkup = users.length
            ? `
              <div class="table-shell career-admin-users">
                <div class="table-row table-head">
                  <span>${await t("career.admin_db.users.id")}</span>
                  <span>${await t("career.admin_db.users.email")}</span>
                  <span>${await t("career.admin_db.users.role")}</span>
                  <span>${await t("career.admin_db.users.created_at")}</span>
                  <span>${await t("career.admin_db.users.last_login_at")}</span>
                  <span>${await t("career.admin_db.users.session")}</span>
                </div>
                <div class="table-scroll">
                  ${users.map((user) => {
                    const createdAt = formatDateTime(user.createdAt);
                    const lastLogin = user.lastLoginAt ? formatDateTime(user.lastLoginAt) : "-";
                    const sessionLabel = user.hasActiveSession ? "âœ“" : "";
                    return `
                      <div class="table-row">
                        <span>${escapeHtml(String(user.id))}</span>
                        <span>${escapeHtml(user.email || "-")}</span>
                        <span>${escapeHtml(user.role || "-")}</span>
                        <span>${escapeHtml(createdAt)}</span>
                        <span>${escapeHtml(lastLogin)}</span>
                        <span>${sessionLabel}</span>
                      </div>
                    `;
                  }).join("")}
                </div>
              </div>
            `
            : `<p class="muted">${escapeHtml(await t("career.admin_db.users.empty"))}</p>`;

          return buildSectionFrame(
            "career.admin_db.eyebrow",
            "career.admin_db.title",
            "career.admin_db.summary",
            `
              ${buildDetailCards([
                { label: await t("career.admin_db.paths.db"), value: escapeHtml(overview.dbPath || "-") },
                { label: await t("career.admin_db.paths.session_file"), value: escapeHtml(overview.sessionFilePath || "-") },
                { label: await t("career.admin_db.users.total"), value: String(users.length) },
              ])}
              <div class="divider"></div>
              ${usersMarkup}
            `
          );
        }
      case "settings":
      default:
        return buildSectionFrame(
          "career.nav.settings",
          "career.settings.title",
          "career.settings.summary",
          buildDetailCards([
            { label: await t("career.settings.theme"), value: localStorage.getItem("theme") || "dark" },
            { label: await t("career.settings.language"), value: careerUi.systemControlled },
            { label: await t("career.settings.modules"), value: careerUi.modulesValue },
          ])
        );
    }
  };

  const setLamp = (element, active) => element?.classList.toggle("is-active", Boolean(active));
  const setCareerGame = (game) => {
    window.selectedGame = game === "ats" ? "ats" : "ets2";
    window.dispatchEvent(new Event("desktop-state-changed"));
    const label = (game || "ets2").toUpperCase();
    if (refs.careerHeroTitle) refs.careerHeroTitle.textContent = label;
    if (refs.careerGameLabel) {
      refs.careerGameLabel.textContent = `${label} | ${careerState.engineOn ? uiText.engineOn : uiText.engineOff}`;
    }
  };
  let activeCareerPanel = "dashboard";

  const setHubVisibility = (visible) => {
    if (isStandaloneEditorPage && visible) {
      window.location.href = "/index.html?choose=1";
      return;
    }
    if (refs.hubScreen) refs.hubScreen.hidden = !visible;
    refs.hubScreen?.classList.toggle("is-hidden", !visible);
  };

  const applyCareerState = () => {
    setLamp(refs.statusGameRunning, careerState.gameRunning);
    setLamp(refs.statusPluginInstalled, careerState.pluginInstalled);
    setLamp(refs.statusSdkConnected, careerState.bridgeConnected);
    setLamp(refs.careerStatusGameRunning, careerState.gameRunning);
    setLamp(refs.careerStatusPluginInstalled, careerState.pluginInstalled);
    setLamp(refs.careerStatusSdkConnected, careerState.bridgeConnected);
    setCareerGame(careerState.activeGame || lastSelectedGame || "ets2");

    const pluginStatusValue = document.getElementById("careerPluginStatusValue");
    const pluginDetailValue = document.getElementById("careerPluginDetailValue");
    const bridgeStatusValue = document.getElementById("careerBridgeStatusValue");
    const bridgeDetailValue = document.getElementById("careerBridgeDetailValue");

    if (pluginStatusValue) pluginStatusValue.textContent = careerState.pluginInstalled ? uiText.pluginOnline : uiText.pluginOffline;
    if (pluginDetailValue) pluginDetailValue.textContent = careerState.pluginInstalled ? uiText.pluginInstalledDetail : uiText.pluginMissingDetail;
    if (bridgeStatusValue) bridgeStatusValue.textContent = careerState.bridgeConnected ? uiText.bridgeOnline : uiText.bridgeOffline;
    if (bridgeDetailValue) bridgeDetailValue.textContent = careerState.bridgeConnected ? uiText.bridgeOnlineDetail : uiText.bridgeOfflineDetail;

    if (!refs.careerConnectionNote) return;
    if (careerState.bridgeConnected && careerState.paused) {
      refs.careerConnectionNote.textContent = careerText.paused;
      return;
    }
    if (careerState.bridgeConnected) {
      refs.careerConnectionNote.textContent = careerText.live;
      return;
    }
    if (!careerState.gameRunning) {
      refs.careerConnectionNote.textContent = careerText.gameStopped;
      return;
    }
    if (!careerState.pluginInstalled) {
      refs.careerConnectionNote.textContent = careerText.missingPlugin;
      return;
    }
    refs.careerConnectionNote.textContent = careerText.waiting;
  };

  const applyHubMode = (mode) => {
    const normalizedMode = mode === "utility" ? "editor" : mode;
    const finalMode = GITHUB_PUBLIC_LOCK && normalizedMode === "career" ? "editor" : normalizedMode; // TEMP_GITHUB_BUILD
    const isCareer = finalMode === "career";
    document.body.classList.toggle("mode-career", isCareer);
    document.body.classList.toggle("mode-editor", !isCareer);
    refs.editorModeBtn?.classList.toggle("active", !isCareer);
    refs.careerModeBtn?.classList.toggle("active", isCareer);
    if (GITHUB_PUBLIC_LOCK) {
      toggleGithubLockState(refs.userMenuBtn, !isCareer, { disable: true }); // TEMP_GITHUB_BUILD
      if (!isCareer && refs.userMenuDropdown) refs.userMenuDropdown.hidden = true;
    }
    void refreshCareerOnboardingGate();
  };

  const updateEditorStage = async (tab) => {
    const meta = editorStageMeta[tab] || editorStageMeta.profile;
    if (refs.editorStageTitle) refs.editorStageTitle.textContent = await t(meta.title);
    if (refs.editorStageSummary) refs.editorStageSummary.textContent = await t(meta.summary);
  };

  const updateOperationalOverview = async () => {
    const levelTable = await loadLevelTable();
    const progressMaxLabel = await t("modals.level_system.progress.max");
    const overview = careerOverview;
    const money = Number(window.currentProfileData?.money ?? 0);
    const xp = Number(window.currentProfileData?.xp ?? 0);
    const level = deriveLevel(xp, levelTable);
    const truckCount = window.allTrucks?.length || 0;
    const trailerCount = window.allTrailers?.length || 0;
    const profileLabel = window.selectedProfilePath
      ? refs.profileNameDisplay?.textContent?.trim() || uiText.noProfile
      : uiText.noProfile;
    const saveLabel = window.selectedSavePath
      ? refs.saveNameDisplay?.textContent?.trim() || uiText.noSave
      : uiText.noSave;
    const companyLabel =
      overview?.economy?.companyName || (window.selectedProfilePath ? profileLabel : uiText.noCompany);

    const emptyMetric = "-";
    const asNumberOrNull = (value) => {
      if (value === null || value === undefined) return null;
      const number = Number(value);
      return Number.isNaN(number) ? null : number;
    };
    const setTextOrEmpty = (element, value, formatter = (v) => String(v)) => {
      if (!element) return;
      if (value === null || value === undefined) {
        element.textContent = emptyMetric;
        return;
      }
      element.textContent = formatter(value);
    };
    const formatTwoDigitOrEmpty = (value) => {
      const numeric = asNumberOrNull(value);
      if (numeric === null) return "--";
      return String(Math.max(0, Math.floor(numeric))).padStart(2, "0");
    };

    const cashBalance = asNumberOrNull(overview?.bank?.cashBalance);
    const careerXp = asNumberOrNull(overview?.reputation?.xpPoints);
    const careerProgress = careerXp === null ? null : getLevelProgress(careerXp, levelTable);
    const careerLevel = careerProgress ? careerProgress.level : asNumberOrNull(overview?.reputation?.level);
    const fleetTrucks = asNumberOrNull(overview?.fleetOverview?.trucks);
    const fleetTrailers = asNumberOrNull(overview?.fleetOverview?.trailers);
    const careerFleet =
      fleetTrucks !== null && fleetTrailers !== null
        ? `${Math.max(0, Math.floor(fleetTrucks))} / ${Math.max(0, Math.floor(fleetTrailers))}`
        : emptyMetric;

    const repLabel = overview?.reputation?.label ?? null;
    const careerReputation = repLabel && careerLevel !== null
      ? `${repLabel} / L${careerLevel}`
      : careerLevel !== null
        ? `L${careerLevel}`
        : emptyMetric;
    const dashboard = overview?.dashboard;
    const employeeOverview = overview?.employeeOverview;
    const jobStats = overview?.jobStats;

    if (refs.editorProfileValue) refs.editorProfileValue.textContent = profileLabel;
    if (refs.editorSaveValue) refs.editorSaveValue.textContent = saveLabel;
    if (refs.editorMoneyValue) refs.editorMoneyValue.textContent = formatCurrency(money);
    if (refs.editorXpValue) refs.editorXpValue.textContent = formatTelemetryNumber(xp, 0);
    if (refs.editorLevelValue) refs.editorLevelValue.textContent = String(level);
    if (GITHUB_PUBLIC_LOCK) {
      toggleGithubLockState(refs.editorFleetCard, true, { tabIndex: null }); // TEMP_GITHUB_BUILD
      if (refs.editorFleetValue) refs.editorFleetValue.textContent = "-- / --";
    } else {
      toggleGithubLockState(refs.editorFleetCard, false, { tabIndex: null });
      if (refs.editorFleetValue) refs.editorFleetValue.textContent = `${truckCount} / ${trailerCount}`;
    }

    if (refs.careerCompanyValue) refs.careerCompanyValue.textContent = companyLabel;
    if (refs.careerSidebarCompany) refs.careerSidebarCompany.textContent = companyLabel;
    setTextOrEmpty(refs.careerSidebarBalance, cashBalance, formatCurrency);
    setTextOrEmpty(refs.careerBalanceValue, cashBalance, formatCurrency);
    if (refs.careerReputationValue) refs.careerReputationValue.textContent = careerReputation;
    if (refs.careerFleetStatusValue) refs.careerFleetStatusValue.textContent = careerFleet;

    if (refs.careerProfileName) refs.careerProfileName.textContent = profileLabel;
    if (refs.careerCompanyHeadline) refs.careerCompanyHeadline.textContent = companyLabel;

    if (refs.careerProfileAvatar) {
      const src = document.getElementById("activeProfileIcon")?.getAttribute("src") || getThemeFallbackIcon();
      if (refs.careerProfileAvatar.getAttribute("src") !== src) {
        refs.careerProfileAvatar.setAttribute("src", src);
      }
      refs.careerProfileAvatar.onerror = () => handleIconError(refs.careerProfileAvatar);
    }

    if (refs.careerLevelValue) refs.careerLevelValue.textContent = careerLevel === null ? emptyMetric : `L${careerLevel}`;
    if (refs.careerXpValue) refs.careerXpValue.textContent = careerXp === null ? emptyMetric : formatTelemetryNumber(careerXp, 0);
    if (refs.careerLevelProgressFill) refs.careerLevelProgressFill.style.width = `${careerProgress ? Math.round(careerProgress.progressPercent) : 0}%`;
    if (refs.careerLevelProgressText) {
      refs.careerLevelProgressText.textContent = careerXp === null
        ? emptyMetric
        : formatLevelProgressText(careerProgress, progressMaxLabel);
    }

    setTextOrEmpty(refs.careerJobsTotalValue, asNumberOrNull(jobStats?.totalJobs), (v) => String(Math.max(0, Math.floor(v))));
    setTextOrEmpty(refs.careerJobsTotalIncomeValue, asNumberOrNull(jobStats?.totalIncome), formatCurrency);
    setTextOrEmpty(refs.careerJobsAverageDistanceValue, asNumberOrNull(jobStats?.averageDistanceKm), formatDistance);
    if (refs.careerJobsSuccessRateValue) {
      const rate = asNumberOrNull(jobStats?.successRate);
      refs.careerJobsSuccessRateValue.textContent = rate === null ? emptyMetric : `${Math.round(rate * 100)}%`;
    }

    setTextOrEmpty(refs.careerLiveRevenueValue, asNumberOrNull(dashboard?.liveIncome), formatCurrency);
    setTextOrEmpty(refs.careerCostFuelValue, asNumberOrNull(dashboard?.fuelCost), formatCurrency);
    setTextOrEmpty(refs.careerCostRepairValue, asNumberOrNull(dashboard?.repairCost), formatCurrency);
    setTextOrEmpty(refs.careerCostTollValue, asNumberOrNull(dashboard?.tollCost), formatCurrency);
    if (refs.careerDriversOnlineValue) refs.careerDriversOnlineValue.textContent = formatTwoDigitOrEmpty(employeeOverview?.onDuty);
    if (refs.careerDriversRestingValue) refs.careerDriversRestingValue.textContent = formatTwoDigitOrEmpty(employeeOverview?.resting);
    const activeTrip = overview?.activeTrip;
    if (refs.careerActiveTripValue) {
      refs.careerActiveTripValue.textContent = activeTrip
        ? `${activeTrip.origin || "--"} -> ${activeTrip.destination || "--"}`
        : careerUi.noActiveTrip;
    }
    if (refs.careerActiveTripSummary) {
      refs.careerActiveTripSummary.textContent = activeTrip
        ? `${formatDistance(activeTrip.distanceKm || 0)} | ${formatDurationCompact(activeTrip.durationSeconds || 0)}`
        : careerUi.tripWaiting;
    }

    renderActiveJobCard();
    renderRecentJobs();
    renderCareerActivityFeed();
    renderCareerLogbook();
    await syncRecoveryPresentation();
  };

  const isModalOpen = (element) => {
    if (!element) return false;
    return window.getComputedStyle(element).display !== "none";
  };

  const isRecoveryViewActive = () => isModalOpen(refs.modalRecoveryCenter);
  const setRecoveryNavActive = () => {};

  const syncRecoveryControls = () => {
    const hasSave = Boolean(window.selectedSavePath);
    const hasHealthProblems = Boolean(activeSaveHealthReport?.problems?.length);
    const hasBackups = activeSaveBackups.length > 0;
    const hasPreview = Boolean(activeRestorePreview?.backupId);

    if (refs.recoveryCenterModalContent) {
      refs.recoveryCenterModalContent.setAttribute("aria-busy", recoveryLoading ? "true" : "false");
    }
    if (refs.saveHealthRefreshBtn) refs.saveHealthRefreshBtn.disabled = recoveryLoading || !hasSave;
    if (refs.saveHealthDeepScanBtn) refs.saveHealthDeepScanBtn.disabled = recoveryLoading || !hasSave;
    if (refs.saveBackupRefreshBtn) refs.saveBackupRefreshBtn.disabled = recoveryLoading || !hasSave;
    if (refs.saveReportCopyBtn) refs.saveReportCopyBtn.disabled = recoveryLoading || !hasSave;
    if (refs.saveLogsExportBtn) refs.saveLogsExportBtn.disabled = recoveryLoading || !hasSave;
    if (refs.saveHealthDetailsToggle) refs.saveHealthDetailsToggle.disabled = recoveryLoading || !hasHealthProblems;
    if (refs.saveBackupDetailsToggle) refs.saveBackupDetailsToggle.disabled = recoveryLoading || !hasBackups;
    if (refs.openRestorePreviewBtn) refs.openRestorePreviewBtn.disabled = recoveryLoading || !hasPreview;
    if (refs.restoreBackupBtn) refs.restoreBackupBtn.disabled = recoveryLoading || !hasPreview;
  };

  const syncRecoveryPresentation = async () => {
    const hasSave = Boolean(window.selectedSavePath);
    const profileLabel = window.selectedProfilePath
      ? refs.profileNameDisplay?.textContent?.trim() || uiText.noProfile
      : uiText.noProfile;
    const saveLabel = hasSave
      ? refs.saveNameDisplay?.textContent?.trim() || uiText.noSave
      : uiText.noSave;
    const healthStatusKey = String(activeSaveHealthReport?.status || "idle").toLowerCase();
    const healthStatusLabel = activeSaveHealthReport
      ? await t(`editor.safety.status.${healthStatusKey}`)
      : uiText.saveSafetyIdle;
    const lastScanLabel = activeSaveHealthReport?.generatedAtUtc
      ? formatDateTime(activeSaveHealthReport.generatedAtUtc)
      : hasSave
        ? recoveryLoading
          ? uiText.recoveryLoading
          : recoveryHasLoaded
            ? uiText.recoveryNoScan
            : uiText.recoveryNotLoaded
        : uiText.noSave;
    const backupLabel = hasSave
      ? recoveryHasLoaded
        ? await t("editor.safety.backups.count", { count: activeSaveBackups.length })
        : uiText.recoveryNotLoaded
      : uiText.noSave;
    if (refs.recoveryStatusProfile) refs.recoveryStatusProfile.textContent = profileLabel;
    if (refs.recoveryStatusSave) refs.recoveryStatusSave.textContent = saveLabel;
    if (refs.recoveryStatusScan) refs.recoveryStatusScan.textContent = lastScanLabel;
    if (refs.recoveryStatusBackups) refs.recoveryStatusBackups.textContent = backupLabel;
    syncRecoveryControls();
  };

  const clearSafeResetInputs = () => {
    if (refs.resetMoney) refs.resetMoney.value = "";
    if (refs.resetLevel) refs.resetLevel.value = "";
    if (refs.resetXp) refs.resetXp.value = "";
  };

  const syncSafeResetCard = () => {
    const hasSave = Boolean(window.selectedSavePath);
    const busy = isApplyingResetValues || isUndoRunning;
    const disableInputs = busy || !hasSave;
    const disableApply = busy || !hasSave;
    const disableUndo = busy || !hasSave || !activeUndoStatus?.canUndo;
    const undoLabel = activeUndoStatus?.canUndo
      ? `${activeUndoStatus.lastUndoLabel || uiText.resetUndoLabel} | ${formatDateTime(activeUndoStatus.lastUndoTimestamp)}`
      : uiText.resetUndoUnavailable;

    [refs.resetMoney, refs.resetLevel, refs.resetXp].forEach((input) => {
      if (!input) return;
      input.disabled = disableInputs;
    });

    if (refs.applyResetValuesBtn) {
      refs.applyResetValuesBtn.disabled = disableApply;
      refs.applyResetValuesBtn.textContent = isApplyingResetValues ? uiText.resetApplyBusy : uiText.resetApplyLabel;
    }
    if (refs.undoLastChangeBtn) {
      refs.undoLastChangeBtn.disabled = disableUndo;
      refs.undoLastChangeBtn.textContent = isUndoRunning ? uiText.resetUndoBusy : uiText.resetUndoLabel;
    }
    if (refs.saveResetHint) {
      refs.saveResetHint.textContent = hasSave ? uiText.resetReadyHint : uiText.resetNoSaveHint;
    }
    if (refs.saveResetUndoStatus) {
      refs.saveResetUndoStatus.textContent = undoLabel;
    }
  };

  const refreshUndoStatus = async () => {
    if (!hasTauri || !window.selectedSavePath) {
      activeUndoStatus = {
        canUndo: false,
        lastUndoLabel: null,
        lastUndoTimestamp: null,
      };
      syncSafeResetCard();
      return;
    }

    try {
      activeUndoStatus = await invoke("get_undo_status");
    } catch (error) {
      console.error("Undo status refresh failed:", error);
      activeUndoStatus = {
        canUndo: false,
        lastUndoLabel: null,
        lastUndoTimestamp: null,
      };
    }
    syncSafeResetCard();
  };

  const closeRecoveryCenterModal = () => {
    if (refs.modalRecoveryCenter) refs.modalRecoveryCenter.style.display = "none";
    setRecoveryNavActive(false);
    closeRestorePreviewModal();
  };

  const openRecoveryCenterModal = async () => {
    closeNavDrawer();
    if (refs.modalRecoveryCenter) refs.modalRecoveryCenter.style.display = "flex";
    setRecoveryNavActive(true);
    void window.logUserAction?.("recovery_center", "start");
    await syncRecoveryPresentation();
    if (hasTauri && window.selectedSavePath && (!recoveryHasLoaded || recoveryDataDirty)) {
      await refreshSaveSafety({ preservePreview: true });
    }
  };

  const closeSafeValueResetModal = () => {
    if (refs.modalSafeValueReset) refs.modalSafeValueReset.style.display = "none";
  };

  const openSafeValueResetModal = async () => {
    closeNavDrawer();
    if (refs.modalSafeValueReset) refs.modalSafeValueReset.style.display = "flex";
    void window.logUserAction?.("safe_value_reset", "start");
    syncSafeResetCard();
    await refreshUndoStatus();
  };

  const formatLogSize = (bytes) => {
    const value = Number(bytes ?? 0);
    if (!Number.isFinite(value) || value <= 0) return "0 B";
    if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(2)} MB`;
    if (value >= 1024) return `${(value / 1024).toFixed(1)} KB`;
    return `${Math.round(value)} B`;
  };

  const getUserLogsLevelFilter = () => {
    switch (activeUserLogsFilter) {
      case "info":
        return "INFO";
      case "warnings":
        return "WARN";
      case "errors":
        return "ERROR";
      default:
        return null;
    }
  };

  const setUserLogsStatus = (state, label) => {
    setModalStatus(refs.userLogsStatusPill, state, label);
  };

  const syncUserLogsControls = () => {
    const busy = userLogsLoading || userLogsExporting || userLogsClearing;
    refs.userLogsFilterButtons.forEach((button) => {
      button.classList.toggle("is-active", button.dataset.userLogFilter === activeUserLogsFilter);
      button.disabled = busy;
    });
    if (refs.userLogsRefreshBtn) refs.userLogsRefreshBtn.disabled = busy;
    if (refs.userLogsExportBtn) refs.userLogsExportBtn.disabled = busy;
    if (refs.userLogsClearBtn) refs.userLogsClearBtn.disabled = busy;
    setUserLogsStatus(busy ? "loading" : "neutral", busy ? uiText.userLogsLoading : uiText.userLogsReady);
  };

  const renderUserLogsStatus = (status) => {
    if (!status) return;
    if (refs.userLogsPath) refs.userLogsPath.textContent = status.logFilePath || "-";
    if (refs.userLogsSize) refs.userLogsSize.textContent = formatLogSize(status.logSizeBytes);
    if (refs.userLogsWarnings) refs.userLogsWarnings.textContent = String(status.warningCount ?? 0);
    if (refs.userLogsErrors) refs.userLogsErrors.textContent = String(status.errorCount ?? 0);
    if (refs.userLogsUpdated) refs.userLogsUpdated.textContent = status.lastModifiedUtc ? formatDateTime(status.lastModifiedUtc) : "-";
  };

  const renderUserLogsViewer = (entries) => {
    if (!refs.userLogsViewer) return;
    refs.userLogsViewer.textContent = entries?.length
      ? entries.map((entry) => entry.rawLine || `[${entry.timestamp}] [${entry.level}] [${entry.module}] ${entry.message}`).join("\n")
      : uiText.userLogsEmpty;
  };

  const refreshUserLogs = async () => {
    if (userLogsLoading) return;
    userLogsLoading = true;
    syncUserLogsControls();

    try {
      const [entries, status] = await Promise.all([
        invoke("get_user_logs", {
          levelFilter: getUserLogsLevelFilter(),
          maxLines: 600,
        }),
        invoke("get_log_status"),
      ]);
      renderUserLogsViewer(entries);
      renderUserLogsStatus(status);
      setUserLogsStatus("success", uiText.userLogsReady);
    } catch (error) {
      console.error("User log refresh failed:", error);
      renderUserLogsViewer([]);
      setUserLogsStatus("error", uiText.userLogsReady);
      window.showToast("toasts.user_logs_load_error", {}, "error");
    } finally {
      userLogsLoading = false;
      syncUserLogsControls();
    }
  };

  const closeUserLogsModal = () => {
    if (refs.modalUserLogs) refs.modalUserLogs.style.display = "none";
  };

  const openUserLogsModal = async () => {
    closeNavDrawer();
    if (refs.modalUserLogs) refs.modalUserLogs.style.display = "flex";
    void window.logUserAction?.("user_logs", "start");
    syncUserLogsControls();
    await refreshUserLogs();
  };

  const exportUserLogs = async () => {
    if (userLogsExporting || userLogsLoading || userLogsClearing) return;
    userLogsExporting = true;
    syncUserLogsControls();
    try {
      await invoke("export_user_logs");
      window.showToast("toasts.user_logs_exported", {}, "success");
      await refreshUserLogs();
    } catch (error) {
      console.error("User log export failed:", error);
      window.showToast("toasts.user_logs_export_error", {}, "error");
    } finally {
      userLogsExporting = false;
      syncUserLogsControls();
    }
  };

  const clearUserLogs = async () => {
    if (userLogsClearing || userLogsLoading || userLogsExporting) return;
    const confirmed = window.confirm(uiText.userLogsClearConfirm);
    if (!confirmed) return;

    userLogsClearing = true;
    syncUserLogsControls();
    try {
      await invoke("clear_user_logs");
      window.showToast("toasts.user_logs_cleared", {}, "success");
      await refreshUserLogs();
    } catch (error) {
      console.error("User log clear failed:", error);
      window.showToast("toasts.user_logs_clear_error", {}, "error");
    } finally {
      userLogsClearing = false;
      syncUserLogsControls();
    }
  };


  const formatEts2PathValue = (value) => String(value || "-");

  const setEts2DataLocationStatus = (state, label) => {
    setModalStatus(refs.ets2DataLocationStatusPill, state, label);
  };

  const syncEts2DataLocationControls = () => {
    const busy = ets2DataLocationLoading || ets2DataLocationChanging;
    const mode = activeEts2DataLocation?.mode || "default";
    refs.ets2DataLocationDefaultBtn?.classList.toggle("is-active", mode === "default");
    refs.ets2DataLocationCustomBtn?.classList.toggle("is-active", mode === "custom");
    [
      refs.ets2DataLocationDefaultBtn,
      refs.ets2DataLocationCustomBtn,
      refs.ets2DataLocationBrowseBtn,
      refs.ets2DataLocationResetBtn,
      refs.ets2DataLocationRefreshBtn,
    ].forEach((button) => {
      if (button) button.disabled = busy;
    });
    if (busy) {
      setEts2DataLocationStatus("loading", uiText.ets2DataLocationLoading);
    }
  };

  const renderEts2DataLocation = async (data) => {
    activeEts2DataLocation = data || null;
    const validation = data?.validation || {};
    const validationLabel = validation.messageKey
      ? await t(validation.messageKey)
      : uiText.ets2DataLocationUnknown;

    if (refs.ets2DataLocationValidation) refs.ets2DataLocationValidation.textContent = validationLabel;
    if (refs.ets2DataLocationHomedir) refs.ets2DataLocationHomedir.textContent = formatEts2PathValue(data?.homedirRoot);
    if (refs.ets2DataLocationGameDir) refs.ets2DataLocationGameDir.textContent = formatEts2PathValue(data?.gameDataDir);
    if (refs.ets2DataLocationProfilesCount) refs.ets2DataLocationProfilesCount.textContent = String(validation.profilesCount ?? 0);
    if (refs.ets2DataLocationProfilesPath) refs.ets2DataLocationProfilesPath.textContent = formatEts2PathValue(data?.profilesDir);
    if (refs.ets2DataLocationSteamProfilesCount) refs.ets2DataLocationSteamProfilesCount.textContent = String(validation.steamProfilesCount ?? 0);
    if (refs.ets2DataLocationSteamProfilesPath) refs.ets2DataLocationSteamProfilesPath.textContent = formatEts2PathValue(data?.steamProfilesDir);
    if (refs.ets2DataLocationLocalModsCount) refs.ets2DataLocationLocalModsCount.textContent = String(validation.localModsCount ?? 0);
    if (refs.ets2DataLocationLocalModsPath) refs.ets2DataLocationLocalModsPath.textContent = formatEts2PathValue(data?.localModDir);
    if (refs.ets2DataLocationConfigPath) refs.ets2DataLocationConfigPath.textContent = formatEts2PathValue(data?.configFile);
    if (refs.ets2DataLocationLogPath) refs.ets2DataLocationLogPath.textContent = formatEts2PathValue(data?.gameLogFile);
    if (refs.ets2DataLocationCrashPath) refs.ets2DataLocationCrashPath.textContent = formatEts2PathValue(data?.gameCrashFile);

    const statusState = validation.status === "ok"
      ? "success"
      : validation.status === "unresolved"
        ? "error"
        : "warning";
    setEts2DataLocationStatus(statusState, validationLabel);
    syncEts2DataLocationControls();
  };

  const refreshEts2DataLocation = async () => {
    if (ets2DataLocationLoading) return;
    ets2DataLocationLoading = true;
    syncEts2DataLocationControls();
    try {
      const data = await invoke("get_ets2_data_location");
      await renderEts2DataLocation(data);
    } catch (error) {
      console.error("ETS2 data location load failed:", error);
      setEts2DataLocationStatus("error", uiText.ets2DataLocationLoadError);
      window.showToast("toasts.ets2_data_location_load_error", {}, "error");
    } finally {
      ets2DataLocationLoading = false;
      syncEts2DataLocationControls();
    }
  };

  const refreshEditorAfterEts2DataLocationChange = async () => {
    setEts2DataLocationStatus("loading", uiText.ets2DataLocationRescanning);
    if (typeof window.refreshAfterEts2DataLocationChange === "function") {
      await window.refreshAfterEts2DataLocationChange();
    }
    if (refs.modalModProfileManager && window.getComputedStyle(refs.modalModProfileManager).display !== "none") {
      await window.loadSandboxPresetsIntoModal?.({ refreshSteamMods: false });
    }
  };

  const applyEts2DataLocationChange = async (action) => {
    if (ets2DataLocationChanging) return;
    ets2DataLocationChanging = true;
    setEts2DataLocationStatus("loading", uiText.ets2DataLocationSaving);
    syncEts2DataLocationControls();
    try {
      const data = await action();
      if (!data) return;
      await renderEts2DataLocation(data);
      await refreshEditorAfterEts2DataLocationChange();
      await refreshEts2DataLocation();
      window.showToast("toasts.ets2_data_location_updated", {}, "success");
    } catch (error) {
      console.error("ETS2 data location update failed:", error);
      window.showToast("toasts.ets2_data_location_update_error", { error: await localizeError(error) }, "error");
    } finally {
      ets2DataLocationChanging = false;
      syncEts2DataLocationControls();
    }
  };

  const closeEts2DataLocationModal = () => {
    if (refs.modalEts2DataLocation) refs.modalEts2DataLocation.style.display = "none";
  };

  const openEts2DataLocationModal = async () => {
    closeNavDrawer();
    if (refs.modalEts2DataLocation) refs.modalEts2DataLocation.style.display = "flex";
    await refreshEts2DataLocation();
  };
  const parseOptionalIntegerInput = (element, errorMessage, { min = null } = {}) => {
    const raw = String(element?.value ?? "").trim();
    if (!raw) return null;
    const value = Number(raw);
    if (!Number.isFinite(value) || !Number.isInteger(value)) {
      throw new Error(errorMessage);
    }
    if (min !== null && value < min) {
      throw new Error(errorMessage);
    }
    return value;
  };

  const collectCustomResetValues = () => {
    const money = parseOptionalIntegerInput(refs.resetMoney, uiText.resetInvalidMoney);
    const level = parseOptionalIntegerInput(refs.resetLevel, uiText.resetInvalidLevel, { min: 0 });
    const xp = parseOptionalIntegerInput(refs.resetXp, uiText.resetInvalidXp, { min: 0 });

    if (money === null && level === null && xp === null) {
      throw new Error(uiText.resetNoValues);
    }

    return {
      money,
      level,
      xp,
    };
  };

  const renderCareerOverview = async (overview) => {
    careerOverview = overview;
    clearCareerLoadFailure();
    await updateOperationalOverview();
    if (overview?.lastTelemetry) {
      renderTelemetry(overview.lastTelemetry);
    }
    if (activeCareerPanel !== "dashboard") {
      await showCareerPanel(activeCareerPanel);
      return;
    }
    applyCareerState();
  };

  const showCareerPanel = async (panel) => {
    activeCareerPanel = panel;
    careerNavButtons.forEach((button) => button.classList.toggle("active", button.dataset.careerPanel === panel));

    const isDashboard = panel === "dashboard";
    refs.careerDashboardShell?.classList.toggle("is-hidden", !isDashboard);
    refs.careerDetailHost?.classList.toggle("is-hidden", isDashboard);

    if (isDashboard) {
      if (refs.careerDetailHost) refs.careerDetailHost.innerHTML = "";
      return;
    }

    if (refs.careerDetailHost) {
      refs.careerDetailHost.innerHTML = await renderCareerDetailPanel(panel);
    }
    applyCareerState();
  };

  const refreshCareerPanel = async () => {
    await updateOperationalOverview();
    await showCareerPanel(activeCareerPanel);
  };

  const setStatusDotTone = (element, tone = "idle") => {
    if (!element) return;
    element.classList.remove("status-dot--clean", "status-dot--risky", "status-dot--broken", "status-dot--idle");
    element.classList.add("status-dot", `status-dot--${tone}`);
  };

  const setModalStatus = (element, state, label) => {
    if (!element) return;
    element.dataset.state = state;
    element.textContent = label;
  };

  const closeRestorePreviewModal = () => {
    if (!refs.modalRestorePreview) return;
    refs.modalRestorePreview.style.display = "none";
  };

  const openRestorePreviewModal = () => {
    if (!refs.modalRestorePreview || !activeRestorePreview?.backupId) return;
    refs.modalRestorePreview.style.display = "flex";
  };

  const getRestorePreviewTone = (preview) => {
    if (!preview?.backupId) return "idle";
    const hasRiskyChanges = (preview.files || []).some((file) => String(file.status || "identical").toLowerCase() !== "identical");
    return hasRiskyChanges ? "risky" : "clean";
  };

  const syncSaveHealthDetailsToggle = async () => {
    const problemCount = activeSaveHealthReport?.problems?.length || 0;
    const hasProblems = problemCount > 0;
    const isOpen = hasProblems && refs.saveHealthDetails ? !refs.saveHealthDetails.hidden : false;
    if (refs.saveHealthDetailsToggle) {
      refs.saveHealthDetailsToggle.hidden = !hasProblems;
      refs.saveHealthDetailsToggle.disabled = recoveryLoading || !hasProblems;
      refs.saveHealthDetailsToggle.textContent = hasProblems
        ? isOpen
          ? await t("editor.safety.actions.hide_details")
          : await t("editor.safety.health.issues_count", { count: problemCount })
        : await t("editor.safety.actions.view_details");
      refs.saveHealthDetailsToggle.setAttribute("aria-expanded", String(isOpen));
    }
    if (!hasProblems && refs.saveHealthDetails) refs.saveHealthDetails.hidden = true;
  };

  const syncSaveBackupDetailsToggle = async () => {
    const hasBackups = activeSaveBackups.length > 0;
    const isOpen = hasBackups && refs.saveBackupDetails ? !refs.saveBackupDetails.hidden : false;
    if (refs.saveBackupDetailsToggle) {
      refs.saveBackupDetailsToggle.hidden = !hasBackups;
      refs.saveBackupDetailsToggle.disabled = recoveryLoading || !hasBackups;
      refs.saveBackupDetailsToggle.textContent = hasBackups
        ? isOpen
          ? await t("editor.safety.actions.hide_backups")
          : await t("editor.safety.actions.view_backups")
        : await t("editor.safety.actions.view_backups");
      refs.saveBackupDetailsToggle.setAttribute("aria-expanded", String(isOpen));
    }
    if (!hasBackups && refs.saveBackupDetails) refs.saveBackupDetails.hidden = true;
  };

  const resetSaveSafetyUi = async () => {
    clearTimeout(pendingSaveSafetyRetry);
    pendingSaveSafetyRetry = null;
    queuedSaveSafetyRefresh = null;
    recoveryHasLoaded = false;
    recoveryLoading = false;
    activeSaveHealthReport = null;
    activeSaveBackups = [];
    activeRestorePreview = null;
    closeRestorePreviewModal();

    setStatusDotTone(refs.saveHealthStatusDot, "idle");
    if (refs.saveHealthStatusText) refs.saveHealthStatusText.textContent = uiText.saveSafetyIdle;
    if (refs.saveHealthSummary) refs.saveHealthSummary.textContent = uiText.saveSafetyNoSelection;
    if (refs.saveHealthProblems) {
      refs.saveHealthProblems.hidden = true;
      refs.saveHealthProblems.innerHTML = "";
    }
    if (refs.saveHealthDetails) refs.saveHealthDetails.hidden = true;
    await syncSaveHealthDetailsToggle();

    setStatusDotTone(refs.saveBackupStatusDot, "idle");
    if (refs.saveBackupStatusText) refs.saveBackupStatusText.textContent = await t("editor.safety.backups.count", { count: 0 });
    if (refs.saveBackupSummary) refs.saveBackupSummary.textContent = uiText.saveSafetyNoBackup;
    if (refs.saveBackupList) {
      refs.saveBackupList.hidden = true;
      refs.saveBackupList.innerHTML = "";
    }
    if (refs.saveBackupDetails) refs.saveBackupDetails.hidden = true;
    await syncSaveBackupDetailsToggle();

    setStatusDotTone(refs.restorePreviewStatusDot, "idle");
    if (refs.restorePreviewStatusText) refs.restorePreviewStatusText.textContent = uiText.saveSafetyNoPreview;
    if (refs.restorePreviewSummary) refs.restorePreviewSummary.textContent = uiText.saveSafetyPreviewEmpty;
    if (refs.openRestorePreviewBtn) refs.openRestorePreviewBtn.disabled = true;
    if (refs.restorePreviewModalSummary) refs.restorePreviewModalSummary.textContent = uiText.saveSafetyPreviewEmpty;
    if (refs.restorePreviewLabel) refs.restorePreviewLabel.textContent = "-";
    if (refs.restorePreviewMeta) refs.restorePreviewMeta.textContent = "-";
    if (refs.restoreBackupBtn) refs.restoreBackupBtn.disabled = true;
    if (refs.restorePreviewNotes) {
      refs.restorePreviewNotes.hidden = true;
      refs.restorePreviewNotes.innerHTML = "";
    }
    if (refs.restorePreviewFiles) {
      refs.restorePreviewFiles.hidden = true;
      refs.restorePreviewFiles.innerHTML = "";
    }
    if (refs.restorePreviewModalContent) refs.restorePreviewModalContent.hidden = true;
    if (refs.restorePreviewEmpty) refs.restorePreviewEmpty.hidden = false;
    setModalStatus(refs.restorePreviewModalState, "neutral", uiText.saveSafetyNoPreview);
    await syncRecoveryPresentation();
  };

  const renderSaveHealthReport = async (report) => {
    activeSaveHealthReport = report;
    const problems = Array.isArray(report?.problems) ? report.problems : [];
    const statusKey = String(report?.status || "clean").toLowerCase();
    const statusTone = statusKey === "broken" ? "broken" : statusKey === "risky" ? "risky" : "clean";
    const statusLabel = await t(`editor.safety.status.${statusKey}`);
    const applyFixLabel = await t("editor.safety.health.fix_apply");
    const syncFixLabel = await t("editor.safety.health.fix_sync");

    setStatusDotTone(refs.saveHealthStatusDot, statusTone);
    if (refs.saveHealthStatusText) refs.saveHealthStatusText.textContent = statusLabel;
    if (refs.saveHealthSummary) refs.saveHealthSummary.textContent = report?.summary || uiText.saveSafetyNoSelection;

    if (!problems.length) {
      if (refs.saveHealthProblems) {
        refs.saveHealthProblems.hidden = true;
        refs.saveHealthProblems.innerHTML = "";
      }
      if (refs.saveHealthDetails) refs.saveHealthDetails.hidden = true;
      await syncSaveHealthDetailsToggle();
      await syncRecoveryPresentation();
      return;
    }

    if (!refs.saveHealthProblems) return;

    refs.saveHealthProblems.hidden = false;
    refs.saveHealthProblems.innerHTML = problems.map((problem) => {
      const evidence = Array.isArray(problem.evidence) && problem.evidence.length
        ? `<ul class="save-problem-evidence">${problem.evidence.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>`
        : "";
      const fixButton = problem.autoFixAvailable && problem.fixId
        ? `<button class="utility-inline-action" type="button" data-save-health-fix="${escapeHtml(problem.fixId)}">${escapeHtml(problem.fixId === "sync_player_xp_level" ? syncFixLabel : applyFixLabel)}</button>`
        : "";
      return `
        <article class="save-problem-card">
          <div class="save-problem-head">
            <div class="save-problem-copy">
              <strong class="save-problem-title">${escapeHtml(problem.title)}</strong>
              <p>${escapeHtml(problem.description || "")}</p>
            </div>
            <div class="save-problem-badges">
              <span class="save-problem-badge" data-severity="${escapeHtml(problem.severity)}">${escapeHtml(problem.severity)}</span>
              <span class="save-problem-badge">${escapeHtml(problem.category)}</span>
            </div>
          </div>
          <p>${escapeHtml(problem.suggestion || "")}</p>
          ${evidence}
          ${fixButton ? `<div class="save-problem-actions">${fixButton}</div>` : ""}
        </article>
      `;
    }).join("");

    await syncSaveHealthDetailsToggle();
    await syncRecoveryPresentation();
  };

  const renderSaveBackups = async (backups) => {
    activeSaveBackups = Array.isArray(backups) ? backups : [];
    const previewLabel = await t("editor.safety.actions.preview");
    const filesSuffix = await t("editor.safety.backups.files_suffix");
    const latestBackup = activeSaveBackups[0] || null;

    setStatusDotTone(refs.saveBackupStatusDot, activeSaveBackups.length ? "clean" : "idle");
    if (refs.saveBackupStatusText) {
      refs.saveBackupStatusText.textContent = await t("editor.safety.backups.count", { count: activeSaveBackups.length });
    }
    if (refs.saveBackupSummary) {
      refs.saveBackupSummary.textContent = latestBackup
        ? `${formatDateTime(latestBackup.createdAtUtc)} | ${latestBackup.actionReason || "-"}`
        : uiText.saveSafetyNoBackup;
    }

    if (!activeSaveBackups.length) {
      if (refs.saveBackupList) {
        refs.saveBackupList.hidden = true;
        refs.saveBackupList.innerHTML = "";
      }
      if (refs.saveBackupDetails) refs.saveBackupDetails.hidden = true;
      await syncSaveBackupDetailsToggle();
      await syncRecoveryPresentation();
      return;
    }

    if (!refs.saveBackupList) return;

    refs.saveBackupList.hidden = false;
    refs.saveBackupList.innerHTML = activeSaveBackups.map((backup) => {
      const selected = activeRestorePreview?.backupId === backup.backupId;
      return `
        <article class="save-backup-card${selected ? " is-selected" : ""}">
          <div class="save-backup-head">
            <div>
              <strong class="save-backup-title">${escapeHtml(backup.actionReason || "-")}</strong>
              <p class="save-backup-meta">${escapeHtml(formatDateTime(backup.createdAtUtc))}</p>
            </div>
            <span class="save-backup-tag">${escapeHtml(String(backup.fileCount || 0))} ${escapeHtml(filesSuffix)}</span>
          </div>
          <p class="save-backup-meta">${escapeHtml([backup.profileName || "-", backup.saveName || "-"].join(" | "))}</p>
          <div class="save-backup-actions">
            <button class="utility-inline-action" type="button" data-backup-preview="${escapeHtml(backup.backupId)}">${escapeHtml(previewLabel)}</button>
          </div>
        </article>
      `;
    }).join("");

    await syncSaveBackupDetailsToggle();
    await syncRecoveryPresentation();
  };

  const renderRestorePreview = async (preview) => {
    activeRestorePreview = preview;
    const changesSuffix = await t("editor.safety.restore.changes_suffix");
    const parseableLabel = await t("editor.safety.restore.parseable");
    const binaryLabel = await t("editor.safety.restore.binary");
    const tone = getRestorePreviewTone(preview);
    const modalState = tone === "risky" ? "warning" : tone === "broken" ? "error" : preview?.backupId ? "success" : "neutral";

    setStatusDotTone(refs.restorePreviewStatusDot, tone);
    if (refs.restorePreviewStatusText) {
      refs.restorePreviewStatusText.textContent = preview?.backupId ? uiText.saveSafetyPreviewReady : uiText.saveSafetyNoPreview;
    }
    if (refs.restorePreviewSummary) {
      refs.restorePreviewSummary.textContent = preview?.backupId
        ? `${formatDateTime(preview.createdAtUtc)} | ${preview.actionReason || "-"}`
        : uiText.saveSafetyPreviewEmpty;
    }
    if (refs.openRestorePreviewBtn) refs.openRestorePreviewBtn.disabled = !preview?.backupId;
    if (refs.restorePreviewModalSummary) {
      refs.restorePreviewModalSummary.textContent = preview?.backupId
        ? [preview.profileName || "-", preview.saveName || "-"].join(" | ")
        : uiText.saveSafetyPreviewEmpty;
    }
    if (refs.restorePreviewLabel) refs.restorePreviewLabel.textContent = preview?.backupId ? preview.actionReason || "-" : "-";
    if (refs.restorePreviewMeta) {
      refs.restorePreviewMeta.textContent = preview?.backupId
        ? formatDateTime(preview.createdAtUtc)
        : "-";
    }
    if (refs.restoreBackupBtn) refs.restoreBackupBtn.disabled = !preview?.backupId;
    setModalStatus(
      refs.restorePreviewModalState,
      modalState,
      preview?.backupId ? uiText.saveSafetyPreviewReady : uiText.saveSafetyNoPreview
    );

    if (!preview) {
      if (refs.restorePreviewEmpty) refs.restorePreviewEmpty.hidden = false;
      if (refs.restorePreviewModalContent) refs.restorePreviewModalContent.hidden = true;
      if (refs.restorePreviewNotes) {
        refs.restorePreviewNotes.hidden = true;
        refs.restorePreviewNotes.innerHTML = "";
      }
      if (refs.restorePreviewFiles) {
        refs.restorePreviewFiles.hidden = true;
        refs.restorePreviewFiles.innerHTML = "";
      }
      await renderSaveBackups(activeSaveBackups);
      await syncRecoveryPresentation();
      return;
    }

    if (refs.restorePreviewEmpty) refs.restorePreviewEmpty.hidden = true;
    if (refs.restorePreviewModalContent) refs.restorePreviewModalContent.hidden = false;

    if (refs.restorePreviewNotes) {
      refs.restorePreviewNotes.hidden = !(preview.notes?.length);
      refs.restorePreviewNotes.innerHTML = (preview.notes || [])
        .map((note) => `<div class="save-restore-note">${escapeHtml(note)}</div>`)
        .join("");
    }

    if (refs.restorePreviewFiles) {
      refs.restorePreviewFiles.hidden = false;
      refs.restorePreviewFiles.innerHTML = (preview.files || []).map((file) => {
        const changes = (file.changes || []).map((change) => `
          <li class="save-restore-change">
            <code>${escapeHtml(change.key)}</code>
            <span>${escapeHtml(change.previousValue || "-")} -> ${escapeHtml(change.nextValue || "-")}</span>
          </li>
        `).join("");
        const checksumMeta = `<p class="save-restore-file-copy"><code>${escapeHtml(file.checksumBefore)}</code> -> <code>${escapeHtml(file.checksumAfter)}</code></p>`;
        return `
          <article class="save-restore-file">
            <div class="save-restore-file-head">
              <div>
                <strong>${escapeHtml(file.relativePath || "-")}</strong>
                <p class="save-restore-file-copy">${escapeHtml(file.changeCount || 0)} ${escapeHtml(changesSuffix)}</p>
              </div>
              <div class="save-restore-meta">
                <span class="save-restore-badge" data-status="${escapeHtml(file.status || "identical")}">${escapeHtml(file.status || "identical")}</span>
                <span class="save-restore-badge">${escapeHtml(file.parseable ? parseableLabel : binaryLabel)}</span>
              </div>
            </div>
            ${checksumMeta}
            ${changes ? `<ul class="save-restore-change-list">${changes}</ul>` : ""}
          </article>
        `;
      }).join("");
    }

    await renderSaveBackups(activeSaveBackups);
    await syncRecoveryPresentation();
  };

  const refreshSaveSafety = async ({ preservePreview = true } = {}) => {
    if (!window.selectedProfilePath || !window.selectedSavePath) {
      clearTimeout(pendingSaveSafetyRetry);
      pendingSaveSafetyRetry = null;
      queuedSaveSafetyRefresh = null;
      await resetSaveSafetyUi();
      return;
    }

    if (!isRecoveryViewActive()) {
      recoveryDataDirty = true;
      clearTimeout(pendingSaveSafetyRetry);
      pendingSaveSafetyRetry = null;
      await syncRecoveryPresentation();
      return activeSaveSafetyRefresh || Promise.resolve();
    }

    if (activeSaveSafetyRefresh) {
      queuedSaveSafetyRefresh = { preservePreview };
      return activeSaveSafetyRefresh;
    }

    activeSaveSafetyRefresh = (async () => {
      recoveryLoading = true;
      syncRecoveryControls();
      await syncRecoveryPresentation();
      try {
        const [health, backups] = await Promise.all([
          invoke("get_active_save_health"),
          invoke("list_active_save_backups"),
        ]);
        await renderSaveHealthReport(health);
        await renderSaveBackups(backups);
        recoveryHasLoaded = true;
        recoveryDataDirty = Boolean(health?.modScanPending);

        const preservedPreview = preservePreview && activeRestorePreview?.backupId
          ? backups.find((backup) => backup.backupId === activeRestorePreview.backupId)?.backupId || null
          : null;
        if (preservedPreview) {
          const preview = await invoke("preview_backup_restore", { backupId: preservedPreview });
          await renderRestorePreview(preview);
        } else {
          await renderRestorePreview(null);
        }

        if (health?.modScanPending) {
          clearTimeout(pendingSaveSafetyRetry);
          pendingSaveSafetyRetry = setTimeout(() => {
            pendingSaveSafetyRetry = null;
            if (!isRecoveryViewActive()) {
              recoveryDataDirty = true;
              void syncRecoveryPresentation();
              return;
            }
            void refreshSaveSafety({ preservePreview: true });
          }, 2500);
        } else {
          clearTimeout(pendingSaveSafetyRetry);
          pendingSaveSafetyRetry = null;
        }
      } catch (error) {
        clearTimeout(pendingSaveSafetyRetry);
        pendingSaveSafetyRetry = null;
        recoveryHasLoaded = false;
        recoveryDataDirty = true;
        console.error("Save safety refresh failed:", error);
        setStatusDotTone(refs.saveHealthStatusDot, "broken");
        if (refs.saveHealthStatusText) refs.saveHealthStatusText.textContent = await t("editor.safety.status.broken");
        if (refs.saveHealthSummary) refs.saveHealthSummary.textContent = await t("ui.save_safety_failed");
        await syncRecoveryPresentation();
      } finally {
        recoveryLoading = false;
        syncRecoveryControls();
        activeSaveSafetyRefresh = null;
        if (queuedSaveSafetyRefresh && window.selectedProfilePath && window.selectedSavePath) {
          const nextRefresh = queuedSaveSafetyRefresh;
          queuedSaveSafetyRefresh = null;
          void refreshSaveSafety(nextRefresh);
        } else {
          queuedSaveSafetyRefresh = null;
        }
        await syncRecoveryPresentation();
      }
    })();

    return activeSaveSafetyRefresh;
  };

  const previewBackupRestore = async (backupId) => {
    if (!backupId) return;
    const preview = await invoke("preview_backup_restore", { backupId });
    await renderRestorePreview(preview);
    openRestorePreviewModal();
  };

  const applySaveHealthFix = async (fixId) => {
    if (!fixId) return;
    const confirmed = window.confirm(await t("editor.safety.health.fix_confirm"));
    if (!confirmed) return;
    await invoke("apply_save_health_fix", { fixId, confirmed: true });
    await loadSelectedSave();
    window.showToast("toasts.safety_health_fix_applied", {}, "success");
  };

  const restoreSelectedBackup = async () => {
    if (!activeRestorePreview?.backupId) return;
    const confirmed = window.confirm(uiText.saveSafetyRestoreConfirm);
    if (!confirmed) return;
    await invoke("restore_backup", { backupId: activeRestorePreview.backupId, confirmed: true });
    closeRestorePreviewModal();
    await loadSelectedSave();
    window.showToast("toasts.safety_restore_success", {}, "success");
  };

  const copySupportReport = async () => {
    const report = await invoke("build_support_report");
    await copyTextToClipboard(report);
    window.showToast("toasts.safety_report_copied", {}, "success");
  };

  const exportLogsBundle = async () => {
    const path = await invoke("export_logs_bundle");
    if (!path) return;
    window.showToast("toasts.safety_logs_exported", { path }, "success");
  };

  const applySafeResetValues = async () => {
    if (!window.selectedSavePath || isApplyingResetValues) return;

    try {
      isApplyingResetValues = true;
      syncSafeResetCard();
      const { money, level, xp } = collectCustomResetValues();
      await invoke("apply_custom_reset_values", { money, level, xp });
      await loadSelectedSave();
      await refreshUndoStatus();
      window.showToast("toasts.reset_values_applied", {}, "success");
    } catch (error) {
      console.error("Apply reset values failed:", error);
      window.showToast(String(error?.message || error || uiText.resetNoValues), "error");
    } finally {
      isApplyingResetValues = false;
      syncSafeResetCard();
    }
  };

  const undoLastSaveChange = async () => {
    if (!window.selectedSavePath || isUndoRunning || !activeUndoStatus?.canUndo) return;

    const confirmed = window.confirm(uiText.resetUndoConfirm);
    if (!confirmed) return;

    try {
      isUndoRunning = true;
      syncSafeResetCard();
      await invoke("undo_last_save_change");
      await loadSelectedSave();
      await refreshUndoStatus();
      window.showToast("toasts.reset_undo_restored", {}, "success");
    } catch (error) {
      console.error("Undo last save change failed:", error);
      window.showToast(String(error?.message || error || uiText.resetUndoUnavailable), "error");
    } finally {
      isUndoRunning = false;
      syncSafeResetCard();
    }
  };

  scheduleSaveSafetyRefresh = () => {
    recoveryDataDirty = Boolean(window.selectedSavePath);
    recoveryHasLoaded = false;
    clearTimeout(pendingSaveSafetyRefresh);
    pendingSaveSafetyRefresh = setTimeout(() => {
      pendingSaveSafetyRefresh = null;
      if (!window.selectedSavePath) {
        void syncRecoveryPresentation();
        return;
      }
      if (saveEditorLoadInProgress) {
        void syncRecoveryPresentation();
        return;
      }
      if (!isRecoveryViewActive()) {
        void syncRecoveryPresentation();
        return;
      }
      void refreshSaveSafety({ preservePreview: true });
    }, 300);
    void syncRecoveryPresentation();
  };

  const updateUIWithCurrentQuicksave = () => {
    void refreshCareerPanel();
  };

  const setEditorPresentationMode = (mode) => {
    const normalizedMode = GITHUB_PUBLIC_LOCK ? "safe" : mode; // TEMP_GITHUB_BUILD
    const isAdvanced = normalizedMode === "advanced";
    document.body.classList.toggle("editor-advanced", isAdvanced);
    document.body.classList.toggle("editor-safe", !isAdvanced);
    refs.saveSafeModeBtn?.classList.toggle("active", !isAdvanced);
    refs.saveAdvancedModeBtn?.classList.toggle("active", isAdvanced);
    if (refs.editorModeNotice) {
      refs.editorModeNotice.textContent = isAdvanced ? uiText.advancedMode : uiText.safeMode;
    }
    localStorage.setItem("ets2_editor_mode", isAdvanced ? "advanced" : "safe");
  };

  const openColorSchemeModal = () => openThemeSettings(openModalMulti);

  const renderTelemetry = (data) => {
    const speed = Number(data?.speed ?? data?.speed_kph ?? 0);
    const fuel = Number(data?.fuel ?? data?.fuel_liters ?? 0);
    const capacity = Number(data?.fuelCapacity ?? data?.fuel_capacity_liters ?? 0);
    const ratio = capacity > 0 ? Math.max(0, Math.min(fuel / capacity, 1)) : 0;
    careerState.pluginInstalled =
      typeof data?.pluginInstalled === "boolean" ? data.pluginInstalled : careerState.pluginInstalled;
    careerState.bridgeConnected =
      typeof data?.sdkConnected === "boolean" ? data.sdkConnected : careerState.bridgeConnected;
    careerState.paused = Number(data?.paused ?? 0) === 1;
    careerState.engineOn = Boolean(data?.engineOn ?? careerState.engineOn);
    if (refs.careerSpeedDial) refs.careerSpeedDial.style.setProperty("--dial-progress", String(Math.min(speed / 180, 1)));
    if (refs.careerSpeedValue) refs.careerSpeedValue.textContent = String(Math.round(speed));
    if (refs.careerGearValue) {
      if (typeof data?.gear === "string") {
        refs.careerGearValue.textContent = data.gear;
      } else {
        const gear = Number(data?.gear ?? 0);
        refs.careerGearValue.textContent = gear === 0 ? "N" : gear > 0 ? String(gear) : `R${Math.abs(gear)}`;
      }
    }
    if (refs.careerFuelValue) {
      refs.careerFuelValue.textContent =
        capacity > 0
          ? `${formatTelemetryNumber(fuel, 1)} / ${formatTelemetryNumber(capacity, 1)} L`
          : `${formatTelemetryNumber(fuel, 1)} L`;
    }
    if (refs.careerFuelPercent) refs.careerFuelPercent.textContent = `${Math.round(ratio * 100)}%`;
    if (refs.careerFuelBarFill) refs.careerFuelBarFill.style.setProperty("--fuel-progress", String(ratio));
    if (refs.careerRpmValue) refs.careerRpmValue.textContent = formatTelemetryNumber(data?.rpm ?? data?.engine_rpm ?? 0, 0);
    applyCareerState();
  };

  let lastTelemetryRenderAt = 0;
  let lastVehicleTelemetryAt = 0;
  let telemetryRenderTimer = 0;
  let pendingTelemetryPayload = null;

  const scheduleTelemetryRender = (payload) => {
    pendingTelemetryPayload = payload;
    if (telemetryRenderTimer) return;
    const now = Date.now();
    const waitMs = Math.max(0, 100 - (now - lastTelemetryRenderAt));
    telemetryRenderTimer = window.setTimeout(() => {
      telemetryRenderTimer = 0;
      lastTelemetryRenderAt = Date.now();
      renderTelemetry(pendingTelemetryPayload);
    }, waitMs);
  };

  const renderCareerStatus = (status) => {
    clearCareerLoadFailure();
    careerState.gameRunning = Boolean(status?.ets2_running || status?.ats_running);
    careerState.pluginInstalled = Boolean(status?.plugin_installed);
    careerState.bridgeConnected = Boolean(status?.bridge_connected);
    careerState.activeGame = status?.active_game || careerState.activeGame || lastSelectedGame || "ets2";
    if (!careerState.bridgeConnected) {
      careerState.paused = false;
      careerState.engineOn = false;
    }
    applyCareerState();
  };
  const updateCareerFlag = (key, value) => {
    careerState[key] = Boolean(value);
    if (key === "bridgeConnected" && !careerState.bridgeConnected) {
      careerState.paused = false;
      careerState.engineOn = false;
    }
    if (key === "pluginInstalled" && !careerState.pluginInstalled) {
      careerState.engineOn = false;
    }
    applyCareerState();
  };

  const activateMode = async (mode) => {
    if (GITHUB_PUBLIC_LOCK && mode === "career") return; // TEMP_GITHUB_BUILD
    applyHubMode(mode);
    setHubVisibility(false);
    closeNavDrawer();
    try {
      await invoke("hub_set_mode", { mode });
    } catch (error) {
      console.error(error);
    }
  };

  document.addEventListener("editor-tab-changed", (event) => {
    void updateEditorStage(event.detail.tab);
  });

  careerNavButtons.forEach((button) => {
    button.addEventListener("click", () => {
      void showCareerPanel(button.dataset.careerPanel);
    });
  });

  const resolveAuthErrorMessage = async (error) => {
    const raw = String(error?.message || error || "").replace(/^Error:\s*/, "").trim();
    if (!raw) return await t("career.auth.errors.unknown");
    const map = {
      "Email is required": "career.auth.errors.email_required",
      "Email is invalid": "career.auth.errors.email_invalid",
      "Email not found": "career.auth.errors.email_not_found",
      "Email is already registered": "career.auth.errors.email_taken",
      "Username is required": "career.auth.errors.username_required",
      "Username is too short": "career.auth.errors.username_too_short",
      "Username is already taken": "career.auth.errors.username_taken",
      "Password must be at least 8 characters": "career.auth.errors.password_too_short",
      "Password confirmation does not match": "career.auth.errors.password_confirm_mismatch",
      "Invalid password": "career.auth.errors.password_invalid",
      "Invalid recovery code": "career.auth.errors.recovery_code_invalid",
      "Consent is required": "career.auth.errors.consent_required",
      "Not authenticated": "career.auth.errors.not_authenticated",
      "Forbidden": "career.auth.errors.forbidden",
    };
    if (raw in map) return await t(map[raw]);
    return raw;
  };

  refs.careerAuthLoginTab?.addEventListener("click", () => applyAuthTab("login"));
  refs.careerAuthRegisterTab?.addEventListener("click", () => applyAuthTab("register"));

  refs.careerLoginSubmit?.addEventListener("click", async () => {
    setInlineError(refs.careerLoginError, "");
    const email = refs.careerLoginEmail?.value?.trim() || "";
    const password = refs.careerLoginPassword?.value || "";

    if (!email) {
      setInlineError(refs.careerLoginError, await t("career.auth.errors.email_required"));
      return;
    }
    if (!password) {
      setInlineError(refs.careerLoginError, await t("career.auth.errors.password_required"));
      return;
    }

    refs.careerLoginSubmit.disabled = true;
    setCareerAuthStatus(await t("career.auth.status_logging_in"));
    try {
      await invoke("auth_login", { email, password, rememberMe: true });
      setCareerAuthStatus("");
      invalidPasswordAttempts = 0;
      if (refs.careerForgotPasswordGate) refs.careerForgotPasswordGate.hidden = true;
      await refreshCareerOnboardingGate();
    } catch (error) {
      setCareerAuthStatus("");
      setInlineError(refs.careerLoginError, await resolveAuthErrorMessage(error));
      const raw = String(error?.message || error || "").replace(/^Error:\s*/, "").trim();
      if (raw === "Invalid password") {
        invalidPasswordAttempts += 1;
        if (refs.careerForgotPasswordGate) refs.careerForgotPasswordGate.hidden = invalidPasswordAttempts < 3;
      }
      console.error("[career] login failed", error);
    } finally {
      refs.careerLoginSubmit.disabled = false;
    }
  });

  refs.careerLoginCancel?.addEventListener("click", () => {
    invalidPasswordAttempts = 0;
    if (refs.careerForgotPasswordGate) refs.careerForgotPasswordGate.hidden = true;
    setCareerAuthStatus("");
    hideCareerAuthGate();
    void activateMode("editor");
    setHubVisibility(true);
  });

  refs.userMenuLogin?.addEventListener("click", async () => {
    setUserMenuOpen(false);
    invalidPasswordAttempts = 0;
    if (refs.careerForgotPasswordGate) refs.careerForgotPasswordGate.hidden = true;
    await activateMode("career");
    showCareerLoginView();
    setCareerAuthStatus("");
  });

  refs.userMenuLogout?.addEventListener("click", async () => {
    setUserMenuOpen(false);
    try {
      await invoke("auth_logout");
    } catch (error) {
      console.error("[auth] logout failed", error);
    }
    pendingRecoveryCodes = null;
    window.careerAuthUser = null;
    void updateUserMenu();
    void refreshCareerOnboardingGate();
  });

  refs.userMenuAdmin?.addEventListener("click", async () => {
    setUserMenuOpen(false);
    await activateMode("career");
    await showCareerPanel("admin_db");
  });

  refs.careerForgotPasswordOpen?.addEventListener("click", () => showPasswordResetPanel());
  refs.careerResetCancel?.addEventListener("click", () => showLoginPanel());

  refs.careerResetSubmit?.addEventListener("click", async () => {
    setInlineError(refs.careerResetError, "");
    const email = refs.careerResetEmail?.value?.trim() || "";
    const recoveryCode = refs.careerResetRecoveryCode?.value?.trim() || "";
    const newPassword = refs.careerResetNewPassword?.value || "";
    const newPasswordConfirm = refs.careerResetPasswordConfirm?.value || "";

    if (!email) {
      setInlineError(refs.careerResetError, await t("career.auth.errors.email_required"));
      return;
    }
    if (!recoveryCode) {
      setInlineError(refs.careerResetError, await t("career.auth.errors.recovery_code_required"));
      return;
    }
    if (!newPassword) {
      setInlineError(refs.careerResetError, await t("career.auth.errors.password_required"));
      return;
    }
    if (!newPasswordConfirm) {
      setInlineError(refs.careerResetError, await t("career.auth.errors.password_confirm_required"));
      return;
    }

    refs.careerResetSubmit.disabled = true;
    setCareerAuthStatus(await t("career.auth.status_resetting"));
    try {
      await invoke("auth_reset_password_with_recovery_code", {
        email,
        recoveryCode,
        newPassword,
        newPasswordConfirm,
      });
      setCareerAuthStatus("");
      window.showToast("career.auth.reset_success", "success");
      showLoginPanel();
    } catch (error) {
      setCareerAuthStatus("");
      setInlineError(refs.careerResetError, await resolveAuthErrorMessage(error));
      console.error("[career] password reset failed", error);
    } finally {
      refs.careerResetSubmit.disabled = false;
    }
  });

  refs.careerRegisterSubmit?.addEventListener("click", async () => {
    setInlineError(refs.careerRegisterError, "");
    const username = refs.careerRegisterUsername?.value?.trim() || "";
    const email = refs.careerRegisterEmail?.value?.trim() || "";
    const password = refs.careerRegisterPassword?.value || "";
    const passwordConfirm = refs.careerRegisterPasswordConfirm?.value || "";
    const consentPrivacy = Boolean(refs.careerRegisterConsentPrivacy?.checked);
    const consentTerms = Boolean(refs.careerRegisterConsentTerms?.checked);

    if (!username) {
      setInlineError(refs.careerRegisterError, await t("career.auth.errors.username_required"));
      return;
    }
    if (!email) {
      setInlineError(refs.careerRegisterError, await t("career.auth.errors.email_required"));
      return;
    }
    if (!password) {
      setInlineError(refs.careerRegisterError, await t("career.auth.errors.password_required"));
      return;
    }
    if (!passwordConfirm) {
      setInlineError(refs.careerRegisterError, await t("career.auth.errors.password_confirm_required"));
      return;
    }
    if (!(consentPrivacy && consentTerms)) {
      setInlineError(refs.careerRegisterError, await t("career.auth.errors.consent_required"));
      return;
    }

    refs.careerRegisterSubmit.disabled = true;
    setCareerAuthStatus(await t("career.auth.status_registering"));
    try {
      await invoke("auth_register", {
        username,
        email,
        password,
        passwordConfirm,
        consentPrivacy,
        consentTerms,
        rememberMe: true,
      });
      setCareerAuthStatus("");
      await refreshCareerOnboardingGate();
    } catch (error) {
      setCareerAuthStatus("");
      setInlineError(refs.careerRegisterError, await resolveAuthErrorMessage(error));
      console.error("[career] register failed", error);
    } finally {
      refs.careerRegisterSubmit.disabled = false;
    }
  });

  const onboardingTabHandler = (tab) => {
    applyOnboardingTab(tab);
    if (tab === "join") {
      renderCompanyList(cachedCompanyList, refs.careerCompanySearch?.value || "");
    }
  };

  refs.careerOnboardingJoinTab?.addEventListener("click", () => onboardingTabHandler("join"));
  refs.careerOnboardingCreateTab?.addEventListener("click", () => onboardingTabHandler("create"));

  refs.careerCompanySearch?.addEventListener("input", () => {
    renderCompanyList(cachedCompanyList, refs.careerCompanySearch?.value || "");
  });

  refs.careerCompanyList?.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-career-company-join]");
    if (!button) return;
    const id = Number(button.getAttribute("data-career-company-join") || 0);
    if (!id) return;

    // MVP: Direct join without invitations / approvals.
    button.disabled = true;
    setCareerAuthStatus(await t("career.onboarding.status_joining"));
    try {
      await invoke("company_join", { companyId: id });
      cachedCompanyListAt = 0;
      setCareerAuthStatus("");
      await refreshCareerOnboardingGate();
    } catch (error) {
      setCareerAuthStatus("");
      window.showToast(await resolveAuthErrorMessage(error), "error");
      console.error("[career] company join failed", error);
    } finally {
      button.disabled = false;
    }
  });

  refs.careerCompanyCreateSubmit?.addEventListener("click", async () => {
    setInlineError(refs.careerCompanyCreateError, "");

    const name = refs.careerCompanyName?.value?.trim() || "";
    const location = refs.careerCompanyLocation?.value?.trim() || "";
    const language = refs.careerCompanyLanguage?.value?.trim() || "";
    const game = refs.careerCompanyGame?.value?.trim() || "";
    const descriptionRaw = refs.careerCompanyDescription?.value || "";
    const description = descriptionRaw.trim() ? descriptionRaw.trim().slice(0, 500) : null;

    if (!name) {
      setInlineError(refs.careerCompanyCreateError, await t("career.company.errors.name_required"));
      return;
    }
    if (!location) {
      setInlineError(refs.careerCompanyCreateError, await t("career.company.errors.location_required"));
      return;
    }
    if (!language) {
      setInlineError(refs.careerCompanyCreateError, await t("career.company.errors.language_required"));
      return;
    }
    if (!game) {
      setInlineError(refs.careerCompanyCreateError, await t("career.company.errors.game_required"));
      return;
    }

    refs.careerCompanyCreateSubmit.disabled = true;
    setCareerAuthStatus(await t("career.onboarding.status_creating"));
    try {
      const logo = await readFileBase64(refs.careerCompanyLogo);
      const header = await readFileBase64(refs.careerCompanyHeader);

      await invoke("company_create_onboarding", {
        name,
        location,
        language,
        game,
        description,
        logoBase64: logo.base64,
        logoMime: logo.mime,
        headerBase64: header.base64,
        headerMime: header.mime,
      });
      cachedCompanyListAt = 0;
      setCareerAuthStatus("");
      await refreshCareerOnboardingGate();
    } catch (error) {
      setCareerAuthStatus("");
      setInlineError(refs.careerCompanyCreateError, await resolveAuthErrorMessage(error));
      console.error("[career] company create failed", error);
    } finally {
      refs.careerCompanyCreateSubmit.disabled = false;
    }
  });

  refs.careerDetailHost?.addEventListener("click", async (event) => {
    const actionButton = event.target.closest("[data-career-action]");
    if (!actionButton) return;

    const { careerAction, jobId } = actionButton.dataset;
    if (actionButton.disabled) return;

    if (careerAction === "generate-recovery-codes") {
      actionButton.disabled = true;
      try {
        const codes = await invoke("auth_generate_recovery_codes");
        pendingRecoveryCodes = Array.isArray(codes) ? codes : null;
        window.showToast("career.account.recovery_codes.generated_toast", "success");
        await refreshCareerPanel();
      } catch (error) {
        console.error("[career] recovery code generation failed", error);
        window.showToast("career.account.recovery_codes.generate_failed", "error");
      } finally {
        actionButton.disabled = false;
      }
      return;
    }

    if (careerAction === "generate-jobs") {
      actionButton.disabled = true;
      try {
        await invoke("career_generate_jobs");
        await renderCareerOverview(await invoke("career_get_overview"));
      } catch (error) {
        console.error("[career] job generation failed", error);
        window.showToast("career.jobs.refresh_failed", "error");
      } finally {
        actionButton.disabled = false;
      }
      return;
    }

    if (careerAction === "accept-job" && jobId) {
      actionButton.disabled = true;
      try {
        await invoke("career_accept_job", { jobId });
        await renderCareerOverview(await invoke("career_get_overview"));
        window.showToast("career.jobs.accept_success", "success");
      } catch (error) {
        console.error("[career] job accept failed", error);
        window.showToast("career.jobs.accept_failed", "error");
      } finally {
        actionButton.disabled = false;
      }
    }
  });

  refs.editorModeBtn?.addEventListener("click", () => activateMode("editor"));
  refs.careerModeBtn?.addEventListener("click", () => {
    if (GITHUB_PUBLIC_LOCK) return; // TEMP_GITHUB_BUILD
    activateMode("career");
  });
  refs.hubEditorCard?.addEventListener("click", () => activateMode("editor"));
  refs.hubCareerCard?.addEventListener("click", () => {
    if (GITHUB_PUBLIC_LOCK) return; // TEMP_GITHUB_BUILD
    activateMode("career");
  });
  refs.hubHomeBtn?.addEventListener("click", () => {
    closeNavDrawer();
    setHubVisibility(true);
  });
  refs.saveColorSchemeBtn?.addEventListener("click", openColorSchemeModal);
  refs.saveSafeModeBtn?.addEventListener("click", () => setEditorPresentationMode("safe"));
  refs.saveAdvancedModeBtn?.addEventListener("click", () => setEditorPresentationMode("advanced"));
  let pendingCareerOverview = null;
  let careerOverviewRenderScheduled = false;

  const scheduleCareerOverviewRender = (overview) => {
    pendingCareerOverview = overview;
    if (careerOverviewRenderScheduled) return;
    careerOverviewRenderScheduled = true;
    window.requestAnimationFrame(() => {
      careerOverviewRenderScheduled = false;
      try {
        void renderCareerOverview(pendingCareerOverview);
      } catch (error) {
        console.warn("[career] overview render failed", error);
      }
    });
  };

  if (!window.__ets2_tool_listeners_registered) {
    window.__ets2_tool_listeners_registered = true;

    listen("hub://mode_changed", (event) => {
      if (isStandaloneEditorPage) return;
      applyHubMode(event.payload.mode ?? event.payload);
    }).catch(console.error);
    listen("telemetry:update", (event) => {
      lastVehicleTelemetryAt = Date.now();
      scheduleTelemetryRender(event.payload);
    }).catch(console.error);
    listen("career://game_running", (event) => updateCareerFlag("gameRunning", event.payload)).catch(console.error);
    listen("career://plugin_installed", (event) => updateCareerFlag("pluginInstalled", event.payload)).catch(console.error);
    listen("career://bridge_connected", (event) => updateCareerFlag("bridgeConnected", event.payload)).catch(console.error);
    listen("career://status", (event) => renderCareerStatus(event.payload)).catch(console.error);
    listen("career://overview", (event) => {
      try {
        if (localStorage.getItem("career_job_debug") === "1") {
          console.log("[career_job_debug] overview.activeJob:", event.payload?.activeJob);
          console.log("[career_job_debug] overview.recentJobs:", event.payload?.recentJobs);
          console.log("[career_job_debug] overview.jobStats:", event.payload?.jobStats);
        }
      } catch (error) {
        console.warn("[career_job_debug] logging failed", error);
      }
      scheduleCareerOverviewRender(event.payload);
    }).catch(console.error);
    listen("career://telemetry_tick", (event) => {
      if (Date.now() - lastVehicleTelemetryAt < 1000) return;
      scheduleTelemetryRender(event.payload);
    }).catch(console.error);
  }

  if (hasTauri) {
    const initialMode = isStandaloneEditorPage
      ? "editor"
      : await safeInvoke("hub_get_mode", {}, { fallback: "editor", silent: true });
    console.log("[ui] initial mode", initialMode);
    applyHubMode(initialMode || "editor");
    setHubVisibility(false);

    try {
      await invoke("auth_restore_session");
    } catch (error) {
      console.warn("[auth] restore session failed", error);
    }

    try {
      window.careerAuthUser = await invoke("auth_get_current_user");
    } catch {
      window.careerAuthUser = null;
    }
    await updateUserMenu();
  } else {
    applyHubMode("editor");
    setHubVisibility(!isStandaloneEditorPage);
    window.careerAuthUser = null;
    await updateUserMenu();
  }

  const saveFormatStatus = document.getElementById("saveFormatStatus");
  const renderSaveFormatStatus = async (status, game) => {
    const key = `save_format.${status}`;
    const copy = await t(key);
    if (!saveFormatStatus || game !== lastSelectedGame) return;
    saveFormatStatus.dataset.translate = key;
    saveFormatStatus.dataset.status = status;
    saveFormatStatus.textContent = copy;
  };
  const checkSaveFormat = () => {
    if (!hasTauri || !saveFormatStatus || !lastSelectedGame) return Promise.resolve();
    if (window.saveFormatCheck) return window.saveFormatCheck;
    const game = lastSelectedGame;
    window.saveFormatCheck = (async () => {
      try {
        const result = await invoke("check_save_format", { game });
        if (game !== lastSelectedGame) return;
        await renderSaveFormatStatus(result.status, game);
        if (!["incorrect", "missing_entry"].includes(result.status)) return;
        const prompt = await t("save_format.confirm");
        const restart = await t("save_format.restart_hint");
        if (game !== lastSelectedGame || !window.confirm(`${prompt}\n\n${restart}`)) return;
        try {
          const updated = await invoke("configure_save_format", {
            game, revision: result.revision, confirmed: true,
          });
          await renderSaveFormatStatus(updated.status, game);
          if (game === lastSelectedGame) window.showToast("save_format.updated", {}, "success");
        } catch (error) {
          console.error("[save-format] update failed", error);
          const current = await invoke("check_save_format", { game }).catch(() => null);
          await renderSaveFormatStatus(current?.status || "unavailable", game);
          if (game === lastSelectedGame) {
            window.showToast("toasts.generic_error_prefix", {
              error: await localizeError(error, "save_format.write_failed"),
            }, "error");
          }
        }
      } catch (error) {
        console.warn("[save-format] check failed", error);
        await renderSaveFormatStatus(String(error) === "save_format.invalid" ? "invalid" : "unavailable", game);
      }
    })().finally(() => { window.saveFormatCheck = null; });
    return window.saveFormatCheck;
  };

  try {
    const rememberedGame = readPreference("game");
    if (["ets2", "ats"].includes(rememberedGame) && rememberedGame !== await invoke("get_selected_game")) {
      await invoke("set_selected_game", { game: rememberedGame });
    }
    const selectedGame = await invoke("get_selected_game");
    careerState.activeGame = selectedGame;
    setCareerGame(selectedGame);
    lastSelectedGame = selectedGame;
    void checkSaveFormat();
    console.log("[ui] selected game", selectedGame);
  } catch (error) {
    console.warn("[ui] selected game load failed", error);
  }

  try {
    renderCareerStatus(await invoke("career_get_status"));
    console.log("[ui] career status loaded");
  } catch (error) {
    console.warn("[ui] career status load failed", error);
  }

  try {
    await renderCareerOverview(await invoke("career_get_overview"));
    console.log("[ui] career overview loaded");
  } catch (error) {
    console.warn("[ui] career overview load failed", error);
  }

  setEditorPresentationMode(GITHUB_PUBLIC_LOCK ? "safe" : (localStorage.getItem("ets2_editor_mode") || "safe"));
  if (GITHUB_PUBLIC_LOCK) {
    toggleGithubLockState(refs.hubCareerCard, true, { disable: true }); // TEMP_GITHUB_BUILD
    toggleGithubLockState(refs.careerModeBtn, true, { disable: true });
  }
  await updateEditorStage(activeTab);
  await showCareerPanel("dashboard");
  await updateOperationalOverview();

  if (refs.versionBtn) {
    refs.versionBtn.textContent = `v${await appVersion()}`;
    refs.versionBtn.addEventListener("click", () => manualUpdateCheck(window.showToast));
  }

  refs.websiteBtn?.addEventListener("click", () => openUrl("https://www.xlieferant.dev/"));
  refs.youtubeBtn?.addEventListener("click", () => openUrl("https://www.youtube.com/@xLieferant"));
  refs.patreonBtn?.addEventListener("click", () => openUrl("https://www.patreon.com/cw/xLieferant"));
  refs.githubBtn?.addEventListener("click", () => openUrl("https://github.com/xLieferant/Save-Edit-Tool"));

  const switchGame = async (game) => {
    if (frontendState.selectionBusy) return;
    if (hasPendingEdits()) {
      window.showToast("ui_refinement.unsaved_changes", "warning");
      return;
    }
    frontendState.selectionBusy = true;
    try {
      await invoke("set_selected_game", { game });
      savePreference("game", game);
      localStorage.setItem("ets2_force_profile_picker_open", "1");
      location.reload();
    } catch (error) {
      showToast("toasts.generic_error_prefix", { error: await localizeError(error) }, "error");
    } finally {
      frontendState.selectionBusy = false;
    }
  };

  refs.ets2Btn?.addEventListener("click", () => switchGame("ets2"));
  refs.atsBtn?.addEventListener("click", () => switchGame("ats"));

  window.selectedProfilePath = null;
  window.selectedSavePath = null;
  window.currentSavePath = null;
  window.currentProfileData = {};
  window.currentQuicksaveData = {};
  window.readSaveGameConfig = {};
  window.baseConfig = {};
  window.allTrucks = [];
  window.playerTruck = null;
  window.allTrailers = [];
  window.playerTrailer = null;
  window.playerTrailerHasActiveJob = false;
  window.playerTrailerJobCargoMass = null;
  window.playerTrailerLoadError = null;
  window.extractPlateText = (plate) => (plate ? plate.replace(/^"|"$/g, "") : "");

  const dropdownCheckIcon = `
    <svg viewBox="0 0 20 20" width="14" height="14" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <path d="M5 10.5 8.2 13.7 15 6.8" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>
  `;

  const syncPickerBackdrop = () => {
    const anyPickerOpen = Boolean(
      refs.profileDropdownList?.classList.contains("show") ||
      refs.saveDropdownList?.classList.contains("show")
    );
    if (!refs.pickerBackdrop) return;
    refs.pickerBackdrop.hidden = !anyPickerOpen;
    refs.pickerBackdrop.classList.toggle("is-visible", anyPickerOpen);
    if (refs.pickerOverlayRoot) {
      refs.pickerOverlayRoot.classList.toggle("is-active", anyPickerOpen);
      refs.pickerOverlayRoot.setAttribute("aria-hidden", anyPickerOpen ? "false" : "true");
    }
  };

  const resetDropdownPanelPosition = (panel) => {
    if (!panel) return;
    panel.style.left = "";
    panel.style.top = "";
    panel.style.width = "";
    panel.style.maxHeight = "";
  };

  const getDropdownTargetHeight = (panel) => {
    if (!panel) return 140;

    const items = Array.from(panel.querySelectorAll(".dropdown-item"));
    if (!items.length) {
      return Math.max(140, Math.min(panel.scrollHeight || 0, 240));
    }

    const visibleItemCount = Math.min(8, items.length);
    const lastVisibleItem = items[visibleItemCount - 1];
    const panelStyle = window.getComputedStyle(panel);
    const paddingBottom = parseFloat(panelStyle.paddingBottom) || 0;

    return Math.max(
      220,
      Math.min(
        panel.scrollHeight || 0,
        Math.ceil(lastVisibleItem.offsetTop + lastVisibleItem.offsetHeight + paddingBottom)
      )
    );
  };

  const getDropdownTargetWidth = (picker, panel) => {
    const viewportPadding = window.innerWidth < 720 ? 16 : 24;
    const maxWidth = Math.max(320, window.innerWidth - (viewportPadding * 2));
    const pickerWidth = Math.ceil(picker?.getBoundingClientRect().width || 0);
    const preferredWidth = panel === refs.profileDropdownList ? 720 : 640;

    return Math.max(
      Math.min(maxWidth, preferredWidth),
      Math.min(maxWidth, Math.max(360, pickerWidth + 120))
    );
  };

  const positionDropdownPanel = (picker, panel) => {
    if (!picker || !panel) return;

    const viewportPadding = window.innerWidth < 720 ? 16 : 24;
    const width = getDropdownTargetWidth(picker, panel);
    const targetHeight = getDropdownTargetHeight(panel);
    const availableHeight = Math.max(140, window.innerHeight - (viewportPadding * 2));
    const maxHeight = Math.min(targetHeight, availableHeight);
    const left = Math.max(viewportPadding, Math.round((window.innerWidth - width) / 2));
    const top = Math.max(viewportPadding, Math.round((window.innerHeight - maxHeight) / 2));

    panel.style.left = `${Math.round(left)}px`;
    panel.style.top = `${Math.round(top)}px`;
    panel.style.width = `${Math.round(width)}px`;
    panel.style.maxHeight = `${Math.round(maxHeight)}px`;
  };

  const syncOpenDropdownPanels = () => {
    if (refs.profileDropdownList?.classList.contains("show")) {
      positionDropdownPanel(refs.profilePicker, refs.profileDropdownList);
    }
    if (refs.saveDropdownList?.classList.contains("show")) {
      positionDropdownPanel(refs.savePicker, refs.saveDropdownList);
    }
    syncPickerBackdrop();
  };

  if (refs.pickerOverlayRoot) {
    [refs.profileDropdownList, refs.saveDropdownList].forEach((panel) => {
      if (panel && panel.parentElement !== refs.pickerOverlayRoot) {
        refs.pickerOverlayRoot.appendChild(panel);
      }
    });
  }

  const setDropdownPanelOpen = (picker, panel, open) => {
    if (!panel) return;
    panel.classList.toggle("show", Boolean(open));
    picker?.classList.toggle("is-open", Boolean(open));
    if (picker) {
      picker.setAttribute("aria-expanded", open ? "true" : "false");
    }
    if (open) {
      window.requestAnimationFrame(() => positionDropdownPanel(picker, panel));
    } else {
      resetDropdownPanelPosition(panel);
    }
    syncPickerBackdrop();
  };

  const closeDropdowns = () => {
    setDropdownPanelOpen(refs.profilePicker, refs.profileDropdownList, false);
    setDropdownPanelOpen(refs.savePicker, refs.saveDropdownList, false);
  };

  const updateDropdownSelectionState = (panel, selectedValue) => {
    panel?.querySelectorAll(".dropdown-item").forEach((item) => {
      const isSelected = item.dataset.dropdownValue === String(selectedValue ?? "");
      item.classList.toggle("is-selected", isSelected);
      item.setAttribute("aria-selected", isSelected ? "true" : "false");
    });
  };

  const bindDropdownItem = (item, onSelect) => {
    item.tabIndex = 0;
    item.setAttribute("role", "option");
    const select = async () => {
      if (frontendState.selectionBusy) return;
      if (hasPendingEdits()) {
        window.showToast("ui_refinement.unsaved_changes", "warning");
        return;
      }
      frontendState.selectionBusy = true;
      item.setAttribute("aria-busy", "true");
      try { await onSelect(); }
      finally {
        frontendState.selectionBusy = false;
        item.removeAttribute("aria-busy");
        window.dispatchEvent(new Event("desktop-state-changed"));
      }
    };
    item.addEventListener("click", select);
    item.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        void select();
      }
    });
  };

  const createDropdownSection = (label = "") => {
    const section = document.createElement("div");
    section.className = "dropdown-section";

    if (label) {
      const heading = document.createElement("div");
      heading.className = "dropdown-section-label";
      heading.textContent = label;
      section.appendChild(heading);
    }

    const items = document.createElement("div");
    items.className = "dropdown-section-items";
    section.appendChild(items);

    return { section, items };
  };

  const createDropdownEmptyState = (message) => {
    const empty = document.createElement("div");
    empty.className = "dropdown-empty";
    empty.textContent = message;
    return empty;
  };

  const createProfileDropdownItem = (profile) => {
    const item = document.createElement("div");
    item.className = "dropdown-item";
    item.dataset.dropdownValue = String(profile.path ?? "");

    const media = document.createElement("div");
    media.className = "dropdown-item-media";

    const img = document.createElement("img");
    img.src = resolveProfileIcon(profile);
    img.className = "profile-icon-dropdown";
    if (profile.avatar) {
      img.dataset.hasAvatar = "true";
      img.onerror = () => handleIconError(img);
    }
    media.appendChild(img);

    const copy = document.createElement("div");
    copy.className = "dropdown-item-copy";

    const title = document.createElement("div");
    title.className = "dropdown-item-title";
    title.textContent = profile.name ?? uiText.noProfile;

    const meta = document.createElement("div");
    meta.className = "dropdown-item-meta";
    meta.textContent = profile.path ?? "";

    copy.appendChild(title);
    copy.appendChild(meta);

    const status = document.createElement("div");
    status.className = "dropdown-item-status";
    status.innerHTML = dropdownCheckIcon;

    item.appendChild(media);
    item.appendChild(copy);
    item.appendChild(status);

    bindDropdownItem(item, async () => {
      window.selectedProfilePath = profile.path;
      refs.profileNameDisplay.textContent = profile.name ?? uiText.noProfile;
      closeDropdowns();
      closeNavDrawer();
      updateDropdownSelectionState(refs.profileDropdownList, profile.path);
      localStorage.setItem("ets2_last_profile", profile.path);
      savePreference(`profile:${lastSelectedGame}`, profile.path);
      try {
        await invoke("save_last_profile", { profilePath: profile.path });
      } catch {}
      await loadSelectedProfile();
    });

    item.classList.toggle("is-selected", window.selectedProfilePath === profile.path);
    item.setAttribute("aria-selected", window.selectedProfilePath === profile.path ? "true" : "false");
    return item;
  };

  const createSaveDropdownItem = (save) => {
    const folder = String(save.folder ?? "").trim();
    const normalizedFolder = folder.toLowerCase();
    const rawName = String(save.name ?? "").trim();
    const titleText = rawName && rawName.toLowerCase() !== normalizedFolder
      ? rawName
      : humanizeToken(folder || "save");

    const item = document.createElement("div");
    item.className = "dropdown-item";
    item.dataset.dropdownValue = String(save.path ?? "");

    const badge = document.createElement("div");
    badge.className = "dropdown-item-badge";
    badge.textContent = normalizedFolder === "quicksave"
      ? "QS"
      : normalizedFolder === "autosave"
        ? "AS"
        : (folder || "SV").slice(0, 3).toUpperCase();

    const copy = document.createElement("div");
    copy.className = "dropdown-item-copy";

    const title = document.createElement("div");
    title.className = "dropdown-item-title";
    title.textContent = titleText;

    const meta = document.createElement("div");
    meta.className = "dropdown-item-meta";
    meta.textContent = folder;

    copy.appendChild(title);
    copy.appendChild(meta);

    const status = document.createElement("div");
    status.className = "dropdown-item-status";
    status.innerHTML = dropdownCheckIcon;

    item.appendChild(badge);
    item.appendChild(copy);
    item.appendChild(status);

    bindDropdownItem(item, async () => {
      const profilePath = window.selectedProfilePath;
      closeDropdowns();
      closeNavDrawer();
      try {
        await invoke("load_profile", { profilePath, savePath: save.path });
        if (window.selectedProfilePath !== profilePath) return;
        window.selectedSavePath = save.path;
        window.currentSavePath = save.path;
        savePreference(`save:${lastSelectedGame}:${profilePath}`, save.path);
        refs.saveNameDisplay.textContent = titleText;
        updateDropdownSelectionState(refs.saveDropdownList, save.path);
        await loadSelectedSave();
      } catch (error) {
        console.error("Save selection failed:", error);
        if (window.selectedProfilePath !== profilePath) return;
        window.selectedSavePath = null;
        window.currentSavePath = null;
        window.currentProfileData = {};
        window.currentQuicksaveData = {};
        refs.saveNameDisplay.textContent = uiText.noSave;
        refs.profileStatus.textContent = uiText.profileError;
        updateDropdownSelectionState(refs.saveDropdownList, null);
        try { await invoke("set_active_profile", { profilePath }); } catch (resetError) {
          console.error("Save selection reset failed:", resetError);
        }
        window.showToast("toasts.save_load_error", {}, "error");
        await loadTools(activeTab);
      }
    });

    item.classList.toggle("is-selected", window.selectedSavePath === save.path);
    item.setAttribute("aria-selected", window.selectedSavePath === save.path ? "true" : "false");
    return item;
  };

  document.addEventListener("click", (event) => {
    const clickedInsideProfilePicker = event.target.closest(".profile-picker") || refs.profileDropdownList?.contains(event.target);
    const clickedInsideSavePicker = event.target.closest(".save-picker") || refs.saveDropdownList?.contains(event.target);
    if (!clickedInsideProfilePicker) setDropdownPanelOpen(refs.profilePicker, refs.profileDropdownList, false);
    if (!clickedInsideSavePicker) setDropdownPanelOpen(refs.savePicker, refs.saveDropdownList, false);
    if (!event.target.closest(".user-menu")) setUserMenuOpen(false);
    if (
      isCompactShell() &&
      event.target.closest(".editor-picker-actions .nav-action, .editor-tabs .nav-btn, .editor-quick-actions .nav-action, .editor-quick-actions .version-btn")
    ) {
      closeNavDrawer();
    }
  });

  refs.pickerOverlayRoot?.addEventListener("click", (event) => {
    if (event.target !== refs.pickerOverlayRoot) return;
    closeDropdowns();
  });

  refs.userMenuBtn?.addEventListener("click", (event) => {
    if (GITHUB_PUBLIC_LOCK && document.body.classList.contains("mode-editor")) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    event.stopPropagation();
    toggleUserMenu();
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      setUserMenuOpen(false);
      closeDropdowns();
      closeNavDrawer();
    }
  });

  refs.profilePicker?.addEventListener("click", (event) => {
    if (event.target.closest(".custom-dropdown-list")) return;
    event.stopPropagation();
    const open = refs.profileDropdownList.classList.contains("show");
    closeDropdowns();
    if (!open) setDropdownPanelOpen(refs.profilePicker, refs.profileDropdownList, true);
  });

  refs.profilePicker?.addEventListener("keydown", (event) => {
    if (event.target !== refs.profilePicker) return;
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    const open = refs.profileDropdownList.classList.contains("show");
    closeDropdowns();
    if (!open) setDropdownPanelOpen(refs.profilePicker, refs.profileDropdownList, true);
  });

  refs.savePicker?.addEventListener("click", (event) => {
    if (event.target.closest(".dropdown-list") || !window.selectedProfilePath) return;
    event.stopPropagation();
    const open = refs.saveDropdownList.classList.contains("show");
    closeDropdowns();
    if (!open) setDropdownPanelOpen(refs.savePicker, refs.saveDropdownList, true);
  });

  refs.savePicker?.addEventListener("keydown", (event) => {
    if (event.target !== refs.savePicker) return;
    if ((event.key !== "Enter" && event.key !== " ") || !window.selectedProfilePath) return;
    event.preventDefault();
    const open = refs.saveDropdownList.classList.contains("show");
    closeDropdowns();
    if (!open) setDropdownPanelOpen(refs.savePicker, refs.saveDropdownList, true);
  });

  if (localStorage.getItem("ets2_force_profile_picker_open") === "1") {
    localStorage.removeItem("ets2_force_profile_picker_open");
    setDropdownPanelOpen(refs.profilePicker, refs.profileDropdownList, true);
  }

  const loadProfileData = async () => {
    window.currentProfileData = await invoke("read_all_save_data");
    if (window.selectedSavePath) {
      try {
        const progression = await invoke("read_project_coaches");
        if (window.currentProfileData && Number.isSafeInteger(progression?.truckXp)) {
          window.currentProfileData.xp = progression.truckXp;
        }
      } catch (error) {
        console.warn("Career XP could not be read from game.sii:", error);
      }
    }
  };
  const loadQuicksave = async () => {
    window.currentQuicksaveData = await invoke("quicksave_game_info");
  };
  const loadProfileSaveConfig = async () => {
    window.readSaveGameConfig = await invoke("read_save_config", { profilePath: window.selectedProfilePath });
  };
  const loadBaseConfig = async () => {
    window.baseConfig = await invoke("read_base_config");
  };
  const loadAllTrucks = async () => {
    try {
      window.playerTruck = await invoke("get_player_truck", { profilePath: window.selectedProfilePath });
      window.allTrucks = [window.playerTruck];
    } catch {
      window.playerTruck = null;
      window.allTrucks = [];
    }
  };
  const loadAllTrailers = async () => {
    try {
      const response = await invoke("get_player_trailer", { profilePath: window.selectedProfilePath });
      const trailer = response && typeof response === "object" && "has_trailer" in response
        ? response.trailer
        : response;
      window.playerTrailer = trailer || null;
      window.allTrailers = trailer ? [trailer] : [];
      window.playerTrailerHasActiveJob = Boolean(response?.has_active_job);
      window.playerTrailerJobCargoMass = Number.isFinite(response?.active_job_cargo_mass)
        ? response.active_job_cargo_mass
        : null;
      window.playerTrailerLoadError = null;
      console.debug("[Trailer] context loaded", {
        hasTrailer: Boolean(window.playerTrailer),
        hasActiveJob: window.playerTrailerHasActiveJob,
        hasActiveJobCargoMass: window.playerTrailerJobCargoMass !== null,
      });
      return {
        trailer: window.playerTrailer,
        hasActiveJob: window.playerTrailerHasActiveJob,
        activeJobCargoMass: window.playerTrailerJobCargoMass,
      };
    } catch (error) {
      console.warn("Player trailer refresh failed:", error);
      window.playerTrailer = null;
      window.allTrailers = [];
      window.playerTrailerHasActiveJob = false;
      window.playerTrailerJobCargoMass = null;
      window.playerTrailerLoadError = String(error);
      return null;
    }
  };

  window.loadProfileData = loadProfileData;
  window.loadQuicksave = loadQuicksave;
  window.loadProfileSaveConfig = loadProfileSaveConfig;
  window.loadBaseConfig = loadBaseConfig;
  window.loadAllTrucks = loadAllTrucks;
  window.loadAllTrailers = loadAllTrailers;
  window.refreshOperationalOverview = updateOperationalOverview;
  window.openRecoveryCenterModal = openRecoveryCenterModal;
  window.openSafeValueResetModal = openSafeValueResetModal;
  window.openUserLogsModal = async () => {
    const { openLogFile } = await import("./modules/shared/diagnostics_ui.js");
    await openLogFile();
  };
  window.openEts2DataLocationModal = openEts2DataLocationModal;
  syncSafeResetCard();
  syncUserLogsControls();

  const syncSelectedGameUi = async () => {
    try {
      const game = await invoke("get_selected_game");
      const previousGame = lastSelectedGame;
      lastSelectedGame = game;
      setCareerGame(game);
      refs.ets2Btn.classList.toggle("active", game !== "ats");
      refs.ets2Btn.disabled = game !== "ats";
      refs.atsBtn.classList.toggle("active", game === "ats");
      refs.atsBtn.disabled = game === "ats";
      if (game !== previousGame) {
        updateToolImagesForGame(game);
        loadTools(activeTab);
      } else {
        updateToolImagesForGame(game);
      }
    } catch (error) {
      console.warn("Game sync failed:", error);
    }
  };

  const loadSelectedSave = async () => {
    if (window.saveSync) { window.saveSync.blockWrites = false; window.saveSync.retries = 0; }
    window.logUserAction("load_save", "start");
    saveEditorLoadInProgress = true;
    try {
      refs.profileStatus.textContent = uiText.loadingSave;
      clearSafeResetInputs();
      activeUndoStatus = {
        canUndo: false,
        lastUndoLabel: null,
        lastUndoTimestamp: null,
      };
      syncSafeResetCard();
      recoveryDataDirty = true;
      recoveryHasLoaded = false;
      await loadProfileData();
      await loadQuicksave();
      await loadProfileSaveConfig();
      await loadBaseConfig();
      await loadAllTrucks();
      await loadAllTrailers();
      await resetSaveSafetyUi();
      if (isRecoveryViewActive()) {
        await refreshSaveSafety({ preservePreview: true });
      }
      await updateOperationalOverview();
      await showCareerPanel(activeCareerPanel);
      refs.profileStatus.textContent = uiText.saveLoaded;
      if (window.saveSync) window.saveSync.lastSuccess = Date.now();
      window.dispatchEvent(new Event("desktop-state-changed"));
      window.showToast("toasts.save_loaded_success", {}, "success");
      loadTools(activeTab);
      window.logUserAction("load_save", "success");
    } catch (error) {
      console.error(error);
      window.showToast("toasts.save_load_error", {}, "error");
      window.logUserAction("load_save", "error");
    } finally {
      saveEditorLoadInProgress = false;
    }
  };

  const successfulSavesByProfile = new Map();
  const scanSavesForProfile = async ({ quiet = false } = {}) => {
    if (!window.selectedProfilePath) return;
    const profilePath = window.selectedProfilePath;
    try {
      const found = await invoke("find_profile_saves", { profilePath });
      if (window.selectedProfilePath !== profilePath) return;
      const previous = successfulSavesByProfile.get(profilePath) || [];
      const candidates = quiet ? found.map((save) => save.success ? save : previous.find((old) => old.path === save.path) || save) : found;
      const saves = candidates
        .filter((save) => save.success && save.kind !== "Invalid")
        .sort((a, b) => {
          const priority = (folder) => folder === "quicksave" ? 0 : folder === "autosave" ? 1 : 2;
          const pA = priority(a.folder.toLowerCase());
          const pB = priority(b.folder.toLowerCase());
          return pA !== pB ? pA - pB : b.folder.localeCompare(a.folder, undefined, { numeric: true });
        });
      successfulSavesByProfile.set(profilePath, saves);
      const pickerScroll = refs.saveDropdownList.scrollTop;
      refs.saveDropdownList.replaceChildren();
      refs.openSaveModalBtn.disabled = saves.length === 0;

      if (!saves.length) {
        refs.saveDropdownList.appendChild(createDropdownEmptyState(uiText.noSave));
        return;
      }

      const quicksaveEntries = saves.filter((save) => String(save.folder || "").toLowerCase() === "quicksave");
      const autosaveEntries = saves.filter((save) => String(save.folder || "").toLowerCase() === "autosave");
      const manualEntries = saves.filter((save) => {
        const folder = String(save.folder || "").toLowerCase();
        return folder !== "quicksave" && folder !== "autosave";
      });

      const appendSaveSection = (label, entries) => {
        if (!entries.length) return;
        const { section, items } = createDropdownSection(label);
        entries.forEach((save) => items.appendChild(createSaveDropdownItem(save)));
        refs.saveDropdownList.appendChild(section);
      };

      appendSaveSection(humanizeToken("quicksave"), quicksaveEntries);
      appendSaveSection(humanizeToken("autosave"), autosaveEntries);
      appendSaveSection("", manualEntries);
      updateDropdownSelectionState(refs.saveDropdownList, window.selectedSavePath);
      const selected = saves.find((save) => save.path === window.selectedSavePath);
      if (selected) refs.saveNameDisplay.textContent = selected.name || humanizeToken(selected.folder);
      await addPickerSearch(refs.saveDropdownList, "desktop.search_saves");
      refs.saveDropdownList.scrollTop = pickerScroll;
    } catch (error) {
      if (quiet) throw error;
      console.error(error);
      showToast("toasts.scan_saves_error", {}, "error");
    }
  };

  const loadSelectedProfile = async () => {
    if (window.saveSync) { window.saveSync.blockWrites = false; window.saveSync.retries = 0; }
    if (!window.selectedProfilePath) return;
    window.logUserAction("load_profile", "start");
    try {
      refs.profileStatus.textContent = uiText.loadingProfile;
      refs.saveDropdownList.innerHTML = "";
      window.selectedSavePath = null;
      window.currentSavePath = null;
      refs.saveNameDisplay.textContent = uiText.noSave;
      await invoke("set_active_profile", { profilePath: window.selectedProfilePath });
      await scanSavesForProfile();
      try {
        await loadBaseConfig();
        await loadProfileSaveConfig();
      } catch {}
      window.currentProfileData = {};
      window.currentQuicksaveData = {};
      window.allTrucks = [];
      window.playerTruck = null;
      window.allTrailers = [];
      window.playerTrailer = null;
      window.playerTrailerHasActiveJob = false;
      window.playerTrailerJobCargoMass = null;
      window.playerTrailerLoadError = null;
      clearSafeResetInputs();
      activeUndoStatus = {
        canUndo: false,
        lastUndoLabel: null,
        lastUndoTimestamp: null,
      };
      syncSafeResetCard();
      recoveryDataDirty = false;
      recoveryHasLoaded = false;
      await resetSaveSafetyUi();
      const cached = JSON.parse(localStorage.getItem("ets2_profiles_cache") || "[]");
      const profileInfo = cached.find((profile) => profile.path === window.selectedProfilePath);
      window.selectedProfileHasAvatar = !!profileInfo?.avatar;
      const iconSrc = resolveProfileIcon(profileInfo);
      const footerIcon = document.getElementById("activeProfileIcon");
      if (footerIcon) {
        footerIcon.src = iconSrc;
        if (window.selectedProfileHasAvatar) footerIcon.onerror = () => handleIconError(footerIcon);
      }
      updateDropdownSelectionState(refs.profileDropdownList, window.selectedProfilePath);
      updateDropdownSelectionState(refs.saveDropdownList, window.selectedSavePath);
      await updateOperationalOverview();
      await showCareerPanel(activeCareerPanel);
      refs.profileStatus.textContent = uiText.profileLoaded;
      window.showToast("toasts.profile_loaded_select_save", {}, "info");
      loadTools(activeTab);
      window.logUserAction("load_profile", "success");
      const rememberedSave = readPreference(`save:${lastSelectedGame}:${window.selectedProfilePath}`);
      const savedItem = [...refs.saveDropdownList.querySelectorAll("[data-dropdown-value]")]
        .find((item) => item.dataset.dropdownValue === rememberedSave);
      if (savedItem) {
        // Programmatic restoration uses the same existing load command; it never
        // writes the save and only runs for a path returned by the fresh scan.
        const profilePath = window.selectedProfilePath;
        await invoke("load_profile", { profilePath, savePath: rememberedSave });
        if (window.selectedProfilePath !== profilePath) return;
        window.selectedSavePath = rememberedSave;
        window.currentSavePath = rememberedSave;
        refs.saveNameDisplay.textContent = savedItem.querySelector(".dropdown-item-title").textContent;
        updateDropdownSelectionState(refs.saveDropdownList, rememberedSave);
        await loadSelectedSave();
      }
    } catch (error) {
      console.error(error);
      refs.profileStatus.textContent = uiText.profileError;
      window.showToast("toasts.profile_load_error", {}, "error");
      window.logUserAction("load_profile", "error");
    }
  };

  const scanProfiles = async ({ saveToBackend = true, showToasts = true, preserveSelection = false } = {}) => {
    const selectedProfile = window.selectedProfilePath;
    const selectedGame = lastSelectedGame;
    if (!preserveSelection) refs.profileStatus.textContent = uiText.scanningProfiles;
    window.logUserAction("scan_profiles", "start");
    try {
      await syncSelectedGameUi();
      const profiles = await invoke("find_ets2_profiles");
      if (preserveSelection && (selectedGame !== lastSelectedGame || selectedProfile !== window.selectedProfilePath)) return;
      const pickerScroll = refs.profileDropdownList.scrollTop;
      refs.profileDropdownList.replaceChildren();
      if (!preserveSelection) refs.profileStatus.textContent = await t("status_text.profiles_found", { count: profiles.length });
      if (showToasts) window.showToast("toasts.profiles_found", {}, "success");
      profiles.filter((profile) => profile.success).forEach((profile) => {
        refs.profileDropdownList.appendChild(createProfileDropdownItem(profile));
      });
      await addPickerSearch(refs.profileDropdownList, "desktop.search_profiles");
      localStorage.setItem("ets2_profiles_cache", JSON.stringify(profiles));
      if (saveToBackend) {
        await invoke("save_profiles_cache", {
          profiles: profiles.map((profile) => ({
            path: profile.path,
            name: profile.name ?? null,
            avatar: profile.avatar ?? null,
            success: !!profile.success,
            message: profile.message ?? null,
          })),
        });
      }
      if (preserveSelection) {
        refs.profileDropdownList.scrollTop = pickerScroll;
        updateDropdownSelectionState(refs.profileDropdownList, selectedProfile);
        const selected = profiles.find((profile) => profile.path === selectedProfile && profile.success);
        if (selected) refs.profileNameDisplay.textContent = selected.name ?? uiText.noProfile;
        return;
      }
      const remoteLast = await invoke("read_last_profile").catch(() => null);
      const last = readPreference(`profile:${lastSelectedGame}`) || remoteLast || localStorage.getItem("ets2_last_profile");
      if (last) {
        const matched = profiles.find((profile) => profile.path === last && profile.success);
        if (matched) {
          window.selectedProfilePath = matched.path;
          refs.profileNameDisplay.textContent = matched.name ?? await t("ui.unknown_profile");
          updateDropdownSelectionState(refs.profileDropdownList, matched.path);
          await loadSelectedProfile();
          return;
        }
      }
      await updateOperationalOverview();
      window.logUserAction("scan_profiles", "success");
    } catch (error) {
      if (preserveSelection) throw error;
      console.error(error);
      refs.profileStatus.textContent = uiText.scanFailed;
      window.showToast("toasts.no_profiles_found", {}, "error");
      window.logUserAction("scan_profiles", "error");
    }
  };

  window.saveSync = {
    running: null, pending: false, manual: false, retries: 0, accepting: false,
    blockWrites: false, mutations: 0, reads: 0, editVersion: 0, revision: null, lastSuccess: null,
  };
  const saveSync = window.saveSync;
  const dirtyInputs = new Map();
  const syncStatus = document.createElement("small");
  syncStatus.id = "saveSyncStatus";
  syncStatus.setAttribute("role", "status");
  syncStatus.setAttribute("aria-live", "polite");
  syncStatus.style.cssText = "display:block;font-size:11px;opacity:.75";
  refs.profileStatus?.parentElement?.appendChild(syncStatus);
  const setSyncStatus = async (status) => {
    syncStatus.dataset.state = status;
    syncStatus.dataset.translate = `save_sync.${status}`;
    const copy = await t(`save_sync.${status}`);
    if (syncStatus.dataset.state === status) syncStatus.textContent = copy;
    window.dispatchEvent(new Event("desktop-state-changed"));
  };
  void setSyncStatus("waiting");
  const syncContext = () => ({ game: lastSelectedGame || "ets2", profilePath: window.selectedProfilePath, savePath: window.selectedSavePath });
  const sameSyncContext = (context) => {
    const current = syncContext();
    return current.game === context.game && current.profilePath === context.profilePath && current.savePath === context.savePath;
  };
  const visible = (element) => element?.isConnected && element.getClientRects().length > 0;
  const filterInput = (element) => element.matches("input[type='search'], [data-garage-search], [data-garage-filter]");
  const inputValue = (element) => element.isContentEditable ? element.textContent
    : element.type === "checkbox" || element.type === "radio" ? String(element.checked) : element.value;
  const hasPendingEdits = () => {
    for (const [element, original] of dirtyInputs) {
      if (!visible(element) || inputValue(element) === original) dirtyInputs.delete(element);
    }
    return dirtyInputs.size > 0 || Array.from(document.querySelectorAll(".modal, .modal-backdrop, [role='dialog']"))
      .some((element) => visible(element) && window.getComputedStyle(element).visibility !== "hidden");
  };
  document.addEventListener("focusin", (event) => {
    const element = event.target;
    if (element.matches("input, select, textarea, [contenteditable='true']") && !filterInput(element) && !dirtyInputs.has(element)) {
      element.dataset.syncOriginal = inputValue(element);
    }
  });
  const trackSaveInput = (event) => {
    const element = event.target;
    if (!element.matches("input, select, textarea, [contenteditable='true']") || filterInput(element)) return;
    saveSync.editVersion++;
    if (!dirtyInputs.has(element)) dirtyInputs.set(element, element.dataset.syncOriginal ?? element.defaultValue ?? "");
  };
  document.addEventListener("input", trackSaveInput, true);
  document.addEventListener("change", trackSaveInput, true);
  let syncTimer = null;
  let conflictNotified = false;
  const scheduleSyncRetry = (delay = 2000) => {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => { syncTimer = null; void requestSaveRefresh(); }, delay);
  };
  const deferSaveRefresh = () => {
    saveSync.pending = true;
    void setSyncStatus("changed");
    if (!conflictNotified) {
      conflictNotified = true;
      window.showToast("save_sync.conflict", {}, "warning");
      window.logUserAction("save_sync_conflict", "deferred");
    }
    // Resume on input/close activity instead of polling a dirty form.
  };
  const performSaveRefresh = async () => {
    const context = syncContext();
    const editVersion = saveSync.editVersion;
    const manual = saveSync.manual;
    saveSync.manual = false;
    saveSync.pending = false;
    if (hasPendingEdits() || saveEditorLoadInProgress || saveSync.mutations || saveSync.reads) {
      saveSync.manual ||= manual;
      if (saveEditorLoadInProgress || saveSync.mutations || saveSync.reads) { saveSync.pending = true; scheduleSyncRetry(500); }
      else deferSaveRefresh();
      return;
    }
    await setSyncStatus("synchronizing");
    const stillSafe = () => sameSyncContext(context) && editVersion === saveSync.editVersion && !hasPendingEdits() && !saveSync.mutations && !saveSync.reads;
    try {
      await scanProfiles({ saveToBackend: manual, showToasts: false, preserveSelection: true });
      if (!sameSyncContext(context)) return;
      if (context.profilePath) await scanSavesForProfile({ quiet: true });
      if (!stillSafe()) { if (sameSyncContext(context)) deferSaveRefresh(); return; }
      const snapshot = await invoke("refresh_savegame", { ...context, force: manual });
      if (!sameSyncContext(context)) return;
      if (!snapshot) throw new Error("save_refresh_empty");
      if (!stillSafe()) { deferSaveRefresh(); return; }
      if (!context.savePath || !snapshot.data) {
        saveSync.retries = 0;
        frontendState.lastChecked = Date.now();
        await setSyncStatus("waiting");
        return;
      }
      // Read into local variables; a failed command must not clear the last good UI.
      const quicksave = await invoke("quicksave_game_info");
      const trucks = await invoke("get_all_trucks", { profilePath: context.profilePath });
      const truck = await invoke("get_player_truck", { profilePath: context.profilePath }).catch((error) => {
        if (String(error).includes("assigned_vehicles/player_vehicles.vehicle nicht gefunden") || String(error).includes("Player Truck mit ID")) return null;
        throw error;
      });
      const trailerResponse = await invoke("get_player_trailer", { profilePath: context.profilePath });
      const baseConfig = manual ? await invoke("read_base_config").catch(() => window.baseConfig) : window.baseConfig;
      const saveConfig = manual ? await invoke("read_save_config", { profilePath: context.profilePath }).catch(() => window.readSaveGameConfig) : window.readSaveGameConfig;
      if (!stillSafe()) { if (sameSyncContext(context)) deferSaveRefresh(); return; }
      const trailer = trailerResponse && typeof trailerResponse === "object" && "has_trailer" in trailerResponse
        ? trailerResponse.trailer : trailerResponse;
      saveSync.accepting = true;
      try {
        await invoke("accept_savegame_refresh", { ...context, revision: snapshot.revision });
      } finally { saveSync.accepting = false; }
      if (!stillSafe()) {
        // Input can arrive while the hash acknowledgement is in flight.
        saveSync.blockWrites = sameSyncContext(context);
        if (sameSyncContext(context)) deferSaveRefresh();
        return;
      }
      window.currentProfileData = snapshot.data;
      window.currentQuicksaveData = quicksave;
      window.allTrucks = trucks || [];
      window.playerTruck = truck;
      window.playerTrailer = trailer || null;
      window.allTrailers = trailer ? [trailer] : [];
      window.playerTrailerHasActiveJob = Boolean(trailerResponse?.has_active_job);
      window.playerTrailerJobCargoMass = trailerResponse?.active_job_cargo_mass ?? null;
      window.playerTrailerLoadError = null;
      window.baseConfig = baseConfig;
      window.readSaveGameConfig = saveConfig;
      saveSync.blockWrites = false;
      saveSync.revision = snapshot.revision;
      saveSync.lastSuccess = Date.now();
      saveSync.retries = 0;
      conflictNotified = false;
      recoveryDataDirty = true;
      recoveryHasLoaded = false;
      await updateOperationalOverview();
      if (stillSafe()) await refreshSaveTools();
      if (!sameSyncContext(context)) return;
      document.dispatchEvent(new CustomEvent("savegame-synchronized", { detail: { ...context, revision: snapshot.revision } }));
      await setSyncStatus("synchronized");
    } catch (error) {
      if (!sameSyncContext(context)) return;
      saveSync.pending = true;
      saveSync.retries++;
      window.logUserAction("save_sync", "temporarily_unavailable");
      await setSyncStatus(String(error).includes("not_found") || String(error).includes("missing") ? "waiting" : "unavailable");
      if (manual) void notify(await t("desktop.refresh_failed"), { type: "error", details: String(error) });
      if (saveSync.retries < 3) scheduleSyncRetry();
    }
  };
  const requestSaveRefresh = ({ manual = false, changed = false } = {}) => {
    if (manual) void checkSaveFormat();
    if (manual || changed) saveSync.retries = 0;
    saveSync.manual ||= manual;
    if (saveSync.running) {
      if (manual || changed) saveSync.pending = true;
      return saveSync.running;
    }
    clearTimeout(syncTimer);
    syncTimer = null;
    refs.refreshBtn?.setAttribute("aria-busy", "true");
    if (refs.refreshBtn) refs.refreshBtn.disabled = true;
    saveSync.running = performSaveRefresh().finally(() => {
      saveSync.running = null;
      refs.refreshBtn?.removeAttribute("aria-busy");
      if (refs.refreshBtn) refs.refreshBtn.disabled = false;
      window.dispatchEvent(new Event("desktop-state-changed"));
      if (saveSync.pending && !syncTimer && saveSync.retries < 3 && !hasPendingEdits()) scheduleSyncRetry(500);
    });
    return saveSync.running;
  };
  window.refreshSavegame = requestSaveRefresh;
  frontendState.refresh = requestSaveRefresh;
  const resumePendingRefresh = () => {
    if (saveSync.pending && !hasPendingEdits()) scheduleSyncRetry(150);
  };
  document.addEventListener("focusout", resumePendingRefresh);
  document.addEventListener("click", () => {
    if (saveSync.pending) scheduleSyncRetry(150);
  });
  const pendingDialogObserver = new MutationObserver((changes) => {
    if (!saveSync.pending) return;
    const dialogChanged = changes.some((change) => change.target.matches?.(".modal, .modal-backdrop, [role='dialog']")
      || [...change.removedNodes].some((node) => node.matches?.(".modal, .modal-backdrop, [role='dialog']")));
    if (dialogChanged) resumePendingRefresh();
  });
  pendingDialogObserver.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["style", "class", "hidden"] });
  window.addEventListener("savegame-modified", () => {
    saveSync.pending = true;
    scheduleSyncRetry(250);
  });
  const unlistenSync = await listen("savegame://changed", ({ payload }) => {
    if (payload && sameSyncContext(payload)) void requestSaveRefresh({ changed: true });
  }).catch((error) => { console.error("Save synchronization listener failed:", error); return () => {}; });
  window.addEventListener("beforeunload", () => { clearTimeout(syncTimer); pendingDialogObserver.disconnect(); unlistenSync(); });

  window.refreshAfterEts2DataLocationChange = async function () {
    localStorage.removeItem("ets2_profiles_cache");
    localStorage.removeItem("ets2_last_profile");
    window.selectedProfilePath = null;
    window.selectedSavePath = null;
    window.currentSavePath = null;
    window.currentProfileData = {};
    window.currentQuicksaveData = {};
    window.readSaveGameConfig = {};
    window.baseConfig = {};
    window.allTrucks = [];
    window.playerTruck = null;
    window.allTrailers = [];
    window.playerTrailer = null;
    window.playerTrailerHasActiveJob = false;
    window.playerTrailerJobCargoMass = null;
    window.playerTrailerLoadError = null;
    window.selectedProfileHasAvatar = false;

    refs.profileDropdownList.innerHTML = "";
    refs.saveDropdownList.innerHTML = "";
    refs.profileNameDisplay.textContent = uiText.noProfile;
    refs.saveNameDisplay.textContent = uiText.noSave;
    refs.openSaveModalBtn.disabled = true;

    clearSafeResetInputs();
    activeUndoStatus = {
      canUndo: false,
      lastUndoLabel: null,
      lastUndoTimestamp: null,
    };
    syncSafeResetCard();
    recoveryDataDirty = true;
    recoveryHasLoaded = false;
    await resetSaveSafetyUi();
    await updateOperationalOverview();
    await scanProfiles({ saveToBackend: true, showToasts: false });
    loadTools(activeTab);
  };
  refs.applyResetValuesBtn?.addEventListener("click", async () => {
    await applySafeResetValues();
  });

  refs.undoLastChangeBtn?.addEventListener("click", async () => {
    await undoLastSaveChange();
  });

  refs.modalRecoveryCenterClose?.addEventListener("click", closeRecoveryCenterModal);

  refs.modalRecoveryCenter?.addEventListener("click", (event) => {
    if (event.target === refs.modalRecoveryCenter) {
      closeRecoveryCenterModal();
    }
  });

  refs.modalSafeValueResetClose?.addEventListener("click", closeSafeValueResetModal);

  refs.modalSafeValueReset?.addEventListener("click", (event) => {
    if (event.target === refs.modalSafeValueReset) {
      closeSafeValueResetModal();
    }
  });


  refs.modalEts2DataLocationClose?.addEventListener("click", closeEts2DataLocationModal);

  refs.modalEts2DataLocation?.addEventListener("click", (event) => {
    if (event.target === refs.modalEts2DataLocation) {
      closeEts2DataLocationModal();
    }
  });

  refs.ets2DataLocationRefreshBtn?.addEventListener("click", refreshEts2DataLocation);

  refs.ets2DataLocationDefaultBtn?.addEventListener("click", async () => {
    await applyEts2DataLocationChange(() => invoke("set_ets2_data_location_mode", {
      mode: "default",
      customHomedir: null,
    }));
  });

  refs.ets2DataLocationCustomBtn?.addEventListener("click", async () => {
    if (!activeEts2DataLocation?.customHomedir) {
      const dialogTitle = await t("modals.ets2_data_location.dialog_title");
      await applyEts2DataLocationChange(() => invoke("choose_ets2_data_location", { dialogTitle }));
      return;
    }
    await applyEts2DataLocationChange(() => invoke("set_ets2_data_location_mode", {
      mode: "custom",
      customHomedir: activeEts2DataLocation.customHomedir,
    }));
  });

  refs.ets2DataLocationBrowseBtn?.addEventListener("click", async () => {
    const dialogTitle = await t("modals.ets2_data_location.dialog_title");
    await applyEts2DataLocationChange(() => invoke("choose_ets2_data_location", { dialogTitle }));
  });

  refs.ets2DataLocationResetBtn?.addEventListener("click", async () => {
    await applyEts2DataLocationChange(() => invoke("reset_ets2_data_location"));
  });
  refs.modalUserLogsClose?.addEventListener("click", closeUserLogsModal);

  refs.modalUserLogs?.addEventListener("click", (event) => {
    if (event.target === refs.modalUserLogs) {
      closeUserLogsModal();
    }
  });

  refs.userLogsRefreshBtn?.addEventListener("click", async () => {
    await refreshUserLogs();
  });

  refs.userLogsExportBtn?.addEventListener("click", async () => {
    await exportUserLogs();
  });

  refs.userLogsClearBtn?.addEventListener("click", async () => {
    await clearUserLogs();
  });

  refs.userLogsFilterButtons.forEach((button) => {
    button.addEventListener("click", async () => {
      const nextFilter = button.dataset.userLogFilter || "all";
      if (nextFilter === activeUserLogsFilter) return;
      activeUserLogsFilter = nextFilter;
      syncUserLogsControls();
      await refreshUserLogs();
    });
  });

  refs.saveHealthRefreshBtn?.addEventListener("click", () => {
    void refreshSaveSafety({ preservePreview: true });
  });

  refs.saveHealthDeepScanBtn?.addEventListener("click", () => {
    recoveryDataDirty = true;
    void refreshSaveSafety({ preservePreview: true });
  });

  refs.saveBackupRefreshBtn?.addEventListener("click", () => {
    void refreshSaveSafety({ preservePreview: true });
  });

  refs.saveHealthDetailsToggle?.addEventListener("click", async () => {
    if (!activeSaveHealthReport?.problems?.length || !refs.saveHealthDetails) return;
    refs.saveHealthDetails.hidden = !refs.saveHealthDetails.hidden;
    await syncSaveHealthDetailsToggle();
  });

  refs.saveBackupDetailsToggle?.addEventListener("click", async () => {
    if (!activeSaveBackups.length || !refs.saveBackupDetails) return;
    refs.saveBackupDetails.hidden = !refs.saveBackupDetails.hidden;
    await syncSaveBackupDetailsToggle();
  });

  refs.saveReportCopyBtn?.addEventListener("click", async () => {
    try {
      await copySupportReport();
    } catch (error) {
      console.error("Copy report failed:", error);
      window.showToast("toasts.safety_copy_failed", {}, "error");
    }
  });

  refs.saveLogsExportBtn?.addEventListener("click", async () => {
    try {
      await exportLogsBundle();
    } catch (error) {
      console.error("Export logs failed:", error);
      window.showToast("toasts.safety_logs_export_failed", {}, "error");
    }
  });

  refs.saveHealthProblems?.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-save-health-fix]");
    if (!button) return;
    try {
      await applySaveHealthFix(button.dataset.saveHealthFix);
    } catch (error) {
      console.error("Save health fix failed:", error);
      window.showToast("toasts.safety_health_fix_failed", {}, "error");
    }
  });

  refs.saveBackupList?.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-backup-preview]");
    if (!button) return;
    try {
      await previewBackupRestore(button.dataset.backupPreview);
    } catch (error) {
      console.error("Backup preview failed:", error);
      window.showToast("toasts.safety_backup_preview_failed", {}, "error");
    }
  });

  refs.openRestorePreviewBtn?.addEventListener("click", () => {
    openRestorePreviewModal();
  });

  refs.restoreBackupBtn?.addEventListener("click", async () => {
    try {
      await restoreSelectedBackup();
    } catch (error) {
      console.error("Backup restore failed:", error);
      window.showToast("toasts.safety_restore_failed", {}, "error");
    }
  });

  refs.modalRestorePreviewClose?.addEventListener("click", () => {
    closeRestorePreviewModal();
  });

  refs.modalRestorePreview?.addEventListener("click", (event) => {
    if (event.target === refs.modalRestorePreview) {
      closeRestorePreviewModal();
    }
  });

  refs.refreshBtn?.addEventListener("click", () => requestSaveRefresh({ manual: true }));

  refs.cloneBtn?.addEventListener("click", async () => {
    if (!window.selectedProfilePath) {
      showToast("toasts.no_profile_selected", {}, "warning");
      return;
    }
    const choice = await openModalMulti("ui.manage_profile", [{
      type: "dropdown",
      id: "action",
      label: "ui.action",
      value: "Duplicate",
      options: ["Duplicate", "Rename"],
      optionLabels: { Duplicate: await t("ui.duplicate"), Rename: await t("ui.rename") },
    }]);
    if (!choice) return;
    if (choice.action === "Duplicate") return openCloneProfileModal();
    const currentName = refs.profileNameDisplay.textContent;
    const newName = await openModalText("ui.rename_profile", "ui.new_name", currentName);
    if (newName && newName.trim() !== "" && newName !== currentName) {
      try {
        window.selectedProfilePath = await invoke("profile_rename", { newName: newName.trim() });
        refs.profileNameDisplay.textContent = newName.trim();
        showToast("toasts.profile_renamed_success", {}, "success");
        await scanProfiles({ saveToBackend: true, showToasts: false });
        await loadSelectedProfile();
      } catch (error) {
        showToast("toasts.profile_rename_error", { error: await localizeError(error) }, "error");
      }
    }
  });

  window.handleCopyControls = async function () {
    if (!window.selectedProfilePath) {
      showToast("toasts.no_source_profile_selected", {}, "warning");
      return;
    }
    const profiles = await invoke("find_ets2_profiles");
    const targets = profiles.filter((profile) => profile.success && profile.path !== window.selectedProfilePath);
    if (!targets.length) {
      showToast("toasts.no_other_profiles", {}, "warning");
      return;
    }
    const result = await openModalMulti("ui.copy_controls", [{
      type: "dropdown",
      id: "target",
      label: "ui.target_profile",
      value: `${targets[0].name} [${targets[0].path}]`,
      options: targets.map((profile) => `${profile.name} [${profile.path}]`),
    }]);
    if (!result?.target) return;
    const target = targets.find((profile) => `${profile.name} [${profile.path}]` === result.target);
    if (!target) return;
    await invoke("copy_profile_controls", {
      sourceProfilePath: window.selectedProfilePath,
      targetProfilePath: target.path,
    });
    showToast("toasts.copy_controls_success", {}, "success");
  };

  window.handleMoveMods = async function () {
    if (!window.selectedProfilePath) {
      showToast("toasts.no_source_profile_selected", {}, "warning");
      return;
    }
    const profiles = await invoke("find_ets2_profiles");
    const targets = profiles.filter((profile) => profile.success && profile.path !== window.selectedProfilePath);
    if (!targets.length) {
      showToast("toasts.no_other_valid_profiles", {}, "warning");
      return;
    }
    const result = await openModalMulti("ui.move_mods", [{
      type: "dropdown",
      id: "target",
      label: "ui.target_profile",
      value: `${targets[0].name} [${targets[0].path}]`,
      options: targets.map((profile) => `${profile.name} [${profile.path}]`),
    }]);
    if (!result?.target) return;
    const target = targets.find((profile) => `${profile.name} [${profile.path}]` === result.target);
    if (!target) return;
    const message = await invoke("copy_mods_to_profile", { targetProfilePath: target.path });
    const count = message.match(/\d+/)?.[0] ?? "?";
    showToast("toasts.move_mods_success", { count }, "success");
  };

  window.showLanguagePicker = async function () {
    try {
      const languages = await invoke("get_available_languages_command");
      const currentLanguage = await invoke("get_current_language_command");

      if (!languages?.length) {
        showToast("ui.no_languages", {}, "error");
        return;
      }

      const optionLabels = languages.reduce((acc, language) => {
        acc[language.code] = language.name;
        return acc;
      }, {});

      const result = await openModalMulti("tools.settings.language.modalTextTitle", [
        {
          type: "dropdown",
          id: "language",
          label: "label.label_language",
          value: currentLanguage,
          options: languages.map((language) => language.code),
          optionLabels,
        },
      ]);

      if (!result?.language || result.language === currentLanguage) {
        return;
      }

      await invoke("set_language_command", { language: result.language });
      invalidateTranslations();
      showToast("toasts.language_updated", {}, "success");
      location.reload();
    } catch (error) {
      console.error("Language picker failed:", error);
      showToast("toasts.load_languages_error", { error: await localizeError(error) }, "error");
    }
  };

  try {
    const cached = await invoke("read_profiles_cache");
    if (cached?.length) {
      refs.profileDropdownList.innerHTML = "";
      cached.filter((profile) => profile.success).forEach((profile) => {
        refs.profileDropdownList.appendChild(createProfileDropdownItem(profile));
      });
    }
  } catch {}

    await resetSaveSafetyUi();
    closeRecoveryCenterModal();
    closeSafeValueResetModal();
    closeUserLogsModal();
    await scanProfiles({ saveToBackend: true, showToasts: true });
    window.addEventListener("resize", () => {
      if (!isCompactShell()) closeNavDrawer();
      syncOpenDropdownPanels();
    });
    window.addEventListener("scroll", syncOpenDropdownPanels, true);
    window.dispatchEvent(new Event("translations-ready"));
  clearCareerLoadFailure();
  console.log("[ui] boot complete");
  } catch (error) {
    console.error("[ui] boot failed", error);
    showCareerLoadFailure(error);
  }
});







