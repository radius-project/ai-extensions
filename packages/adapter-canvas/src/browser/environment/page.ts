import { beginEntry, NOOP_TEARDOWN } from "../lifecycle.js";
import { queryValue } from "../query.js";
import { readString } from "../json.js";
import {
  parseGhCommandPresentation,
  type GhCommandPresentation
} from "../../gh-command-display.js";
import { readPageState } from "../pages/state.js";
import { ENVIRONMENT_PAGE_STATE_ID } from "../../pages/browser-state-ids.js";
import {
  initializeCredentialsPane,
  isCredentialsPaneController
} from "./credentials.js";
import {
  initializeDiscoveryPanel,
  type DiscoveryPanelHandle
} from "./discovery.js";
import { initializeAwsDeployIdentity } from "./aws-deploy-identity.js";
import {
  gkeClusterValue,
  initializeGkeClusterPicker,
  parseGcpClusterChoice
} from "./gke-clusters.js";
import { createPluginCloudPanels } from "./plugin-cloud.js";
import {
  createEnvironmentConfirmDialog,
  inPageNotices
} from "./confirm-dialog.js";
import { validateEnvironmentName } from "./form-validation.js";
import {
  findNamespaceConflict,
  initializeEnvironmentPane,
  isEnvironmentPaneController,
  type EnvironmentPaneController
} from "./environments.js";
import {
  initializeEnvironmentOperations,
  type EnvironmentOperationsController,
  type OperationRecord
} from "./operations.js";
import {
  initializeCredentialProfilesPanel,
  providerLabel,
  type CredentialProfile,
  type CredentialProvider,
  type GithubReadiness
} from "./profiles.js";
import type { BrowserTeardown } from "../lifecycle.js";
import type { AbortHandle, BrowserContext, DomInputElement } from "../ports.js";
import {
  KUBERNETES_NAMESPACE_ERROR,
  isAwsRoleName,
  isKubernetesNamespace
} from "@radius-project/core/platforms";

export const ENVIRONMENT_PAGE_ENTRY_KEY = "environment-page";
export const CREATE_ENVIRONMENT_OPERATION_PATH = "/api/operations";
export { ENVIRONMENT_PAGE_STATE_ID };

interface EnvironmentPageState {
  readonly repo: string;
  readonly branch: string;
  readonly activeSubtab: "credentials" | "environments";
  readonly awsEnabled: boolean;
  readonly gcpEnabled: boolean;
  readonly mutationNonce: string;
  readonly ghCommandPresentation: GhCommandPresentation;
}

export interface EnvironmentPageOptions {
  readonly selectableProviders?: readonly CredentialProvider[];
}

function parsePageState(context: BrowserContext): EnvironmentPageState {
  const state = readPageState(context, ENVIRONMENT_PAGE_STATE_ID);
  return {
    repo: readString(state, "repo"),
    branch: readString(state, "branch"),
    mutationNonce: readString(state, "mutationNonce"),
    awsEnabled: state.awsEnabled === true,
    gcpEnabled: state.gcpEnabled === true,
    ghCommandPresentation: parseGhCommandPresentation(
      state.ghCommandPresentation
    ),
    activeSubtab:
      readString(state, "activeSubtab") === "credentials" ? "credentials" : (
        "environments"
      )
  };
}

function input(context: BrowserContext, id: string): DomInputElement | null {
  return context.dom.inputById(id);
}

function optimisticOperation(
  kind: string,
  environment: string,
  provider: string,
  now: number,
  summary: string
): OperationRecord {
  return {
    operationId: "pending",
    kind,
    environment,
    provider,
    state: "running",
    terminalState: null,
    summary,
    currentStage: "",
    stages: [],
    steps: [],
    failure: null,
    cleanup: {
      state: "",
      rollbackBeforeCommit: undefined,
      retry: { startsCleanly: false, guidance: "" },
      warnings: [],
      created: [],
      retainedArtifacts: [],
      reused: [],
      cleaned: [],
      manualActionRequired: []
    },
    actions: [],
    guidance: [],
    headline: null,
    activeCommandKind: "",
    nextTransition: null,
    verification: null,
    inputRequired: null,
    startedAt: new Date(now).toISOString(),
    endedAt: null,
    terminal: null
  };
}

export function initializeEnvironmentPage(
  context: BrowserContext,
  options: EnvironmentPageOptions = {}
): BrowserTeardown {
  const newEnvironment = context.dom.byId("new-env-btn");
  const cancelEnvironment = context.dom.byId("cancel-env-btn");
  const createProfile = context.dom.byId("env-create-profile-link");
  const newCredential = context.dom.byId("new-cred-btn");
  const createButton = input(context, "deploy-btn");
  const environmentInput = input(context, "env-name-input");
  const targetRepoInput = input(context, "target-repo");
  const branchInput = input(context, "deploy-branch-select");
  const clientIdInput = input(context, "az-client-id");
  const appNameInput = input(context, "az-app-name-input");
  const appIdInput = input(context, "az-selected-app-id");
  const formStatus = context.dom.byId("deploy-status");
  const azureNamespaceError = context.dom.byId("azure-namespace-error");
  const awsNamespaceError = context.dom.byId("aws-namespace-error");
  // Rendered only while the GCP switch is on.
  const gcpNamespaceError = context.dom.byId("gcp-namespace-error");
  if (
    !context.dom.byId(ENVIRONMENT_PAGE_STATE_ID) ||
    !context.dom.byId("pane-environments") ||
    !context.dom.byId("pane-credentials") ||
    !newEnvironment ||
    !cancelEnvironment ||
    !createProfile ||
    !newCredential ||
    !createButton ||
    !environmentInput ||
    !targetRepoInput ||
    !branchInput ||
    !clientIdInput ||
    !appNameInput ||
    !appIdInput ||
    !formStatus ||
    !azureNamespaceError ||
    !awsNamespaceError
  ) {
    return NOOP_TEARDOWN;
  }
  // Parsed before the binding is claimed: a throw here would otherwise leave
  // the entry key claimed forever and escape the compiled entry's IIFE.
  const state = parsePageState(context);
  const scope = beginEntry(context, ENVIRONMENT_PAGE_ENTRY_KEY);
  if (!scope) return NOOP_TEARDOWN;

  let selectedProfile: CredentialProfile | null = null;
  let githubReadiness: GithubReadiness | null = null;
  let creating = false;
  let createAbort: AbortHandle | null = null;
  // Assigned right after construction; the discovery panel only reports
  // infrastructure changes in response to later discovery or user input.
  let discoveryHandle: DiscoveryPanelHandle | null = null;
  const awsInfrastructureError = (): string =>
    selectedProfile?.provider === "aws" && discoveryHandle ?
      discoveryHandle.awsInfrastructureError()
    : "";
  const refreshCreateEligibility = (): void => {
    createButton.disabled =
      creating ||
      !selectedProfile ||
      githubReadiness?.ready !== true ||
      awsInfrastructureError() !== "";
  };
  const discovery = initializeDiscoveryPanel(context, {
    mutationNonce: state.mutationNonce,
    onInfrastructureChange: refreshCreateEligibility
  });
  discoveryHandle = discovery;

  if (!discovery) {
    scope.teardown();
    return NOOP_TEARDOWN;
  }
  const confirmDialog = createEnvironmentConfirmDialog(context);
  const notices = inPageNotices(confirmDialog, context.dialogs);
  const awsIdentity = initializeAwsDeployIdentity(context, scope, {
    repo: state.repo,
    environmentName: () => environmentInput.value,
    promptRoleSelection: discovery.promptAppSelection
  });

  const pluginClouds = createPluginCloudPanels(context);
  // Rendered only while the GCP switch is on.
  const gkeClusters = initializeGkeClusterPicker(context);
  const profiles = initializeCredentialProfilesPanel(context, {
    repo: state.repo,
    selectableProviders: options.selectableProviders ?? [
      "azure",
      ...(state.awsEnabled ? (["aws"] as const) : []),
      ...(state.gcpEnabled ? (["gcp"] as const) : []),
      ...pluginClouds.clouds
    ],
    mutationNonce: state.mutationNonce,
    ghCommandPresentation: state.ghCommandPresentation,
    environmentName: () => environmentInput.value,
    onReadinessChange(readiness) {
      githubReadiness = readiness;
      refreshCreateEligibility();
    },
    onProfileChange(profile) {
      selectedProfile = profile;
      awsIdentity.setProfile(profile?.provider === "aws" ? profile : null);
      if (profile?.provider === "gcp") void gkeClusters?.load(profile);
      pluginClouds.show(profile);
      refreshCreateEligibility();
      const summary = context.dom.byId("env-profile-summary");
      if (summary) {
        summary.textContent =
          profile ?
            `${profile.name} (${providerLabel(profile.provider)})`
          : "No credential profile selected";
      }
      const detail = context.dom.byId("env-profile-detail");
      const status = context.dom.byId("env-profile-status");
      if (detail) {
        detail.innerHTML = profile ? (status?.innerHTML ?? "") : "";
        detail.style.display = profile ? "" : "none";
      }
      const next = context.dom.inputById("env-step1-next");
      if (next) next.disabled = !profile;
      const hint = context.dom.byId("env-step1-hint");
      if (hint) hint.style.display = profile ? "none" : "";
    },
    discoverResources(provider, subscriptionId, tenantId, options) {
      void discovery.discoverResources(
        provider,
        subscriptionId,
        tenantId,
        options
      );
    }
  });
  if (!profiles) {
    confirmDialog?.teardown();
    discovery.teardown();
    scope.teardown();
    return NOOP_TEARDOWN;
  }
  scope.on(environmentInput, "input", profiles.invalidateReadiness);
  scope.on(environmentInput, "input", awsIdentity.refreshHelp);

  // Credential actions call into the environment controller only after user
  // interaction, so construct credentials first and close over the controller
  // assigned immediately afterward. This makes the construction ordering
  // explicit without installing a silent nullable fallback.
  let environments: EnvironmentPaneController;
  let operations: EnvironmentOperationsController;

  // Terminal behavior for a delete operation, shared by the start path
  // (startDeleteProgress) and the rejoin path (resumeProgress), so the user
  // sees the same acknowledgement whether they stay on the panel or return to
  // it while the delete is still running.
  const handleDeleteTerminal = (op: OperationRecord): void => {
    environments.loadEnvironmentTable();
    const succeeded =
      op.terminalState === "succeeded" ||
      op.terminalState === "succeeded_with_warnings";
    // Azure environments own a Microsoft Entra app registration that Radius
    // never deletes automatically (it may be shared). Tell the user it was left
    // behind so they can remove it in Azure if they want to.
    if (
      !succeeded ||
      (op.provider !== "azure" &&
        op.provider !== "aws" &&
        op.provider !== "gcp") ||
      !confirmDialog
    ) {
      return;
    }
    const withWarnings = op.terminalState === "succeeded_with_warnings";
    const outcome =
      withWarnings ?
        `The environment "${op.environment}" was deleted, but some cleanup steps reported warnings — check the progress panel for details.`
      : `The environment "${op.environment}" was deleted.`;
    if (op.provider === "gcp") {
      confirmDialog.show({
        title:
          withWarnings ?
            "Environment deleted with warnings"
          : "Environment deleted",
        message: `${outcome}\n\nThe progress panel lists the grants and cluster access Radius removed. It kept the project's workload identity pool, because other environments may use it. If nothing needs it, delete it with gcloud or in the `,
        messageLink: {
          label: "Google Cloud console",
          href: "https://console.cloud.google.com/iam-admin/workload-identity-pools",
          suffix: "."
        },
        confirmLabel: "Done",
        confirmVariant: "primary",
        hideCancel: true
      });
      return;
    }
    if (op.provider === "aws") {
      confirmDialog.show({
        title:
          withWarnings ?
            "Environment deleted with warnings"
          : "Environment deleted",
        message: `${outcome}\n\nThe progress panel lists what was removed from the deploy IAM role and the cluster's access, and what was kept. Radius never deletes the role itself, because other environments or repositories may use it. If nothing needs it, delete it in the `,
        messageLink: {
          label: "AWS IAM console",
          href: "https://console.aws.amazon.com/iam/home#/roles",
          suffix: "."
        },
        confirmLabel: "Done",
        confirmVariant: "primary",
        hideCancel: true
      });
      return;
    }
    confirmDialog.show({
      title:
        withWarnings ?
          "Environment deleted with warnings"
        : "Environment deleted",
      message: `${outcome}\n\nIts Microsoft Entra app registration was not deleted — Radius never removes app registrations automatically because they can be shared by other environments or services. If you no longer need it, delete it in the `,
      messageLink: {
        label: "Azure portal",
        href: "https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade",
        suffix: "."
      },
      confirmLabel: "Done",
      confirmVariant: "primary",
      hideCancel: true
      // "Done" only acknowledges this notice. It must NOT dismiss the progress
      // panel — the panel carries its own dismiss button ("OK" for a clean
      // delete, "Exit" for a warning outcome), and that button is the single
      // action that persists the dismissal server-side. Dismissing from here as
      // well would tear the panel down behind the user's back the moment they
      // acknowledge the Entra-app notice.
    });
  };
  const credentials = initializeCredentialsPane(
    context,
    {
      repo: state.repo,
      mutationNonce: state.mutationNonce,
      ghCommandPresentation: state.ghCommandPresentation,
      awsEnabled: state.awsEnabled,
      gcpEnabled: state.gcpEnabled,
      decisions: notices,
      ...(confirmDialog ? { confirmDialog } : {})
    },
    {
      selectEnvironmentsSubtab() {
        environments.switchSubtab("environments");
      },
      openEnvironmentForm(preset) {
        environments.showEnvironmentForm(preset);
      },
      credentialCreated(name) {
        void profiles.loadProfiles(name).then(() => {
          environments.showWizardStep(2);
          environmentInput.focus();
        });
      }
    }
  );
  if (!isCredentialsPaneController(credentials)) {
    confirmDialog?.teardown();
    profiles.teardown();
    discovery.teardown();
    scope.teardown();
    return NOOP_TEARDOWN;
  }

  const initializedEnvironments = initializeEnvironmentPane(
    context,
    {
      repo: state.repo,
      decisions: notices,
      ...(confirmDialog ? { confirmDialog } : {})
    },
    {
      loadCredentialTable() {
        credentials.loadCredentialTable();
      },
      loadProfiles(preselectName) {
        return profiles.loadProfiles(preselectName);
      },
      loadGitHubIdentity(fresh) {
        void profiles.loadGithubIdentity(fresh);
      },
      clearSharedAppPin() {
        discovery.clearSharedAppPin();
      },
      setPendingInfraSelection(config, provider) {
        discovery.setPendingInfraSelection(config, provider);
      },
      preserveInfraSelection(provider) {
        discovery.preserveInfraSelection(provider);
      },
      canSubmit() {
        return (
          !creating &&
          selectedProfile !== null &&
          githubReadiness?.ready === true &&
          awsInfrastructureError() === ""
        );
      },
      startDeleteProgress(environment, provider) {
        environments.hideTerminalBanners();
        operations.stopProgress();
        operations.renderProgress(
          optimisticOperation(
            "delete",
            environment,
            provider,
            context.clock.now(),
            `Deleting ${environment}…`
          )
        );
        operations.focusPanel();
        operations.trackProgress(environment, provider, handleDeleteTerminal);
      }
    }
  );

  if (!isEnvironmentPaneController(initializedEnvironments)) {
    confirmDialog?.teardown();
    credentials.teardown();
    profiles.teardown();
    discovery.teardown();
    scope.teardown();
    return NOOP_TEARDOWN;
  }
  environments = initializedEnvironments;

  const restoreCreateButton = (): void => {
    creating = false;
    environments.resetSubmitButton();
  };

  const initializedOperations = initializeEnvironmentOperations(context, {
    repo: state.repo,
    mutationNonce: state.mutationNonce,
    ghCommandPresentation: state.ghCommandPresentation,
    deps: {
      showSuccessBanner: environments.showSuccess,
      showActionRequired: environments.showActionRequired,
      showSetupWarnings: environments.showWarnings,
      showError: environments.showError,
      reloadEnvironmentsTable: environments.loadEnvironmentTable,
      // The page owns the `creating` latch. Every terminal path, including one
      // reached after Stop, Retry, Rollback, or Exit, must release it before the
      // user can start another setup without reloading the page.
      resetSubmitButton: restoreCreateButton,
      onDeleteTerminal: handleDeleteTerminal,
      promptServiceManagementReference:
        discovery.promptServiceManagementReference,
      promptAppSelection: discovery.promptAppSelection
    }
  });

  if (!initializedOperations) {
    confirmDialog?.teardown();
    credentials.teardown();
    environments.teardown();
    profiles.teardown();
    discovery.teardown();
    scope.teardown();
    return NOOP_TEARDOWN;
  }
  operations = initializedOperations;

  const showFormError = (message: string): void => {
    formStatus.className = "status error";
    formStatus.textContent = message;
    formStatus.style.display = "block";
  };

  const clearNamespaceError = (provider: CredentialProvider): void => {
    const error = provider === "aws" ? awsNamespaceError : azureNamespaceError;
    error.hidden = true;
    error.textContent = "";
    context.dom
      .selectById(`${provider}-namespace-select`)
      ?.removeAttribute("aria-invalid");
    context.dom
      .inputById(`${provider}-namespace-custom`)
      ?.removeAttribute("aria-invalid");
  };

  const showNamespaceError = (
    provider: CredentialProvider,
    focus = true
  ): void => {
    const error = provider === "aws" ? awsNamespaceError : azureNamespaceError;
    error.textContent = KUBERNETES_NAMESPACE_ERROR;
    error.hidden = false;
    const select = context.dom.selectById(`${provider}-namespace-select`);
    const custom = context.dom.inputById(`${provider}-namespace-custom`);
    select?.setAttribute("aria-invalid", "true");
    custom?.setAttribute("aria-invalid", "true");
    if (focus) {
      (select?.value === "__custom__" ? custom : select)?.focus();
    }
  };

  const failCreate = (message: string): void => {
    restoreCreateButton();
    operations.hideProgress();
    environments.showError(message);
  };

  const createEnvironment = (): void => {
    if (creating) return;
    if (!selectedProfile) {
      showFormError("Please select a credential profile.");
      return;
    }
    if (
      githubReadiness?.ready !== true ||
      githubReadiness.selectionHandle === ""
    ) {
      showFormError(
        "Re-check the selected GitHub account before creating the environment."
      );
      return;
    }
    const environment = environmentInput.value.trim();
    const environmentNameError = validateEnvironmentName(environment);
    if (environmentNameError !== "") {
      showFormError(environmentNameError);
      return;
    }
    const targetRepo = targetRepoInput.value.trim();
    if (targetRepo === "" || targetRepo !== state.repo) {
      showFormError(
        "The repository context changed. Reopen the environment page and try again."
      );
      return;
    }
    if (selectedProfile.provider === "gcp") {
      createGcpEnvironment(
        selectedProfile,
        githubReadiness.selectionHandle,
        environment,
        targetRepo
      );
      return;
    }
    if (pluginClouds.clouds.includes(selectedProfile.provider)) {
      createPluginCloudEnvironment(
        selectedProfile,
        githubReadiness.selectionHandle,
        environment,
        targetRepo
      );
      return;
    }
    const provider = selectedProfile.provider === "aws" ? "aws" : "azure";
    const tenantId = (selectedProfile.tenantId ?? "").trim();
    const subscriptionId = (selectedProfile.subscriptionId ?? "").trim();
    const accountId = (selectedProfile.accountId ?? "").trim();
    const region = (selectedProfile.region ?? "").trim();
    const infrastructure = discovery.currentInfraSelection(provider);
    const cluster = (infrastructure.cluster ?? "").trim();
    const selectedNamespace = infrastructure.namespace ?? "";
    const namespaceSelect = context.dom.selectById(
      `${provider}-namespace-select`
    );
    const namespace =
      selectedNamespace ||
      (namespaceSelect?.value === "__custom__" ? "" : "default");
    const resourceGroup = (infrastructure.resourceGroup ?? "").trim();
    if (provider === "azure" && resourceGroup === "") {
      showFormError("Please specify a resource group.");
      return;
    }
    if (cluster === "") {
      showFormError(
        provider === "azure" ?
          "Please specify an AKS cluster."
        : "Please specify an EKS cluster."
      );
      return;
    }
    clearNamespaceError(provider);
    if (!isKubernetesNamespace(namespace)) {
      showNamespaceError(provider);
      return;
    }
    // The profile's identity is validated before the namespace conflict check,
    // because the check compares on it. A profile that cannot name its
    // subscription or account makes two same-named clusters indistinguishable,
    // and the check would report a collision when the real fault is the profile.
    // That diagnosis is also unactionable: no namespace change fixes it.
    if (provider === "azure" && (subscriptionId === "" || tenantId === "")) {
      showFormError(
        "The selected profile needs both a tenant ID and subscription ID. Delete the profile and create it again with those values before creating the environment."
      );
      return;
    }
    if (provider === "aws" && (accountId === "" || region === "")) {
      showFormError(
        "The selected profile needs both an account ID and region. Delete the profile and create it again with those values before creating the environment."
      );
      return;
    }
    const awsRole = awsIdentity.request();
    if (provider === "aws") {
      const infrastructureError = awsInfrastructureError();
      if (infrastructureError !== "") {
        showFormError(infrastructureError);
        return;
      }
      if (awsRole.existingRoleArn === "" && !isAwsRoleName(awsRole.roleName)) {
        showFormError(
          "Enter an IAM role name of up to 64 letters, digits, or + = , . @ _ - characters."
        );
        return;
      }
    }
    // The resource group the chosen AKS cluster lives in, which scopes its name
    // within the subscription. Resolved once: the same value identifies the
    // cluster for the conflict check below and is sent for the environment to
    // store, so the wizard and the server cannot disagree about which cluster
    // this is.
    const clusterResourceGroup =
      provider === "azure" ?
        discovery.findAzureClusterResourceGroup(cluster)
      : "";
    const namespaceConflict = findNamespaceConflict(
      environments.listedEnvironments(),
      {
        provider,
        cluster,
        namespace,
        subscriptionId,
        clusterResourceGroup,
        accountId,
        region,
        excludeEnvironment: environments.editingEnvironment()
      }
    );
    if (namespaceConflict) {
      showFormError(
        `Namespace "${namespace}" on cluster "${cluster}" already belongs to environment "${namespaceConflict.name}". Radius allows one environment per namespace, so choose a different namespace or deploy to "${namespaceConflict.name}".`
      );
      return;
    }

    const body = createBody(
      targetRepo,
      environment,
      provider,
      cluster,
      namespace,
      selectedProfile,
      githubReadiness.selectionHandle
    );
    if (provider === "azure") {
      body.clientId = clientIdInput.value.trim();
      body.tenantId = tenantId;
      body.subscriptionId = subscriptionId;
      body.resourceGroup = resourceGroup;
      body.clusterResourceGroup = clusterResourceGroup;
      body.appName = appNameInput.value.trim();
      body.appId = appIdInput.value;
    } else {
      body.roleName = awsRole.roleName;
      body.existingRoleArn = awsRole.existingRoleArn;
      body.region = region;
      body.accountId = accountId;
      body.vpcId = (infrastructure.vpcId ?? "").trim();
      body.subnetIds = (infrastructure.subnetIds ?? "").trim();
    }
    submitCreate(body, environment, provider);
  };

  const createBody = (
    targetRepo: string,
    environment: string,
    provider: CredentialProvider,
    cluster: string,
    namespace: string,
    profile: CredentialProfile,
    selectionHandle: string
  ): Record<string, unknown> => ({
    repo: targetRepo,
    environment,
    provider,
    cluster,
    namespace,
    profileName: profile.name,
    origin: "environment",
    resumeTarget: { page: "planned", repo: targetRepo, branch: state.branch },
    resumeBranch: state.branch,
    resumeReason: "View planned graph",
    branch: branchInput.value || state.branch,
    selectionHandle
  });

  // GCP has no discovered infrastructure: the profile names the project and
  // region, and the form names the cluster the runner reaches and a namespace.
  const createGcpEnvironment = (
    profile: CredentialProfile,
    selectionHandle: string,
    environment: string,
    targetRepo: string
  ): void => {
    const projectId = (profile.projectId ?? "").trim();
    const projectNumber = (profile.projectNumber ?? "").trim();
    const region = (profile.region ?? "").trim();
    if (projectId === "" || projectNumber === "" || region === "") {
      showFormError(
        "The selected profile needs a project ID, project number, and region. Delete the profile and create it again with those values before creating the environment."
      );
      return;
    }
    const clusterSelect = context.dom.selectById("gcp-cluster-select");
    const namespaceInput = context.dom.inputById("gcp-namespace-input");
    if (!clusterSelect || !namespaceInput || !gcpNamespaceError) {
      showFormError(
        "This page can't create GCP environments. Reopen the environment page and try again."
      );
      return;
    }
    const choice = parseGcpClusterChoice(clusterSelect.value);
    const namespace = namespaceInput.value.trim() || "default";
    gcpNamespaceError.hidden = true;
    namespaceInput.removeAttribute("aria-invalid");
    if (!isKubernetesNamespace(namespace)) {
      gcpNamespaceError.textContent = KUBERNETES_NAMESPACE_ERROR;
      gcpNamespaceError.hidden = false;
      namespaceInput.setAttribute("aria-invalid", "true");
      namespaceInput.focus();
      return;
    }
    const cluster =
      choice.gcpCluster === "gke" ?
        gkeClusterValue(choice.gkeLocation, choice.gkeCluster)
      : choice.gcpCluster;
    const namespaceConflict = findNamespaceConflict(
      environments.listedEnvironments(),
      {
        provider: "gcp",
        cluster,
        namespace,
        excludeEnvironment: environments.editingEnvironment()
      }
    );
    if (namespaceConflict) {
      showFormError(
        `Namespace "${namespace}" already belongs to environment "${namespaceConflict.name}". Radius allows one environment per namespace, so choose a different namespace or deploy to "${namespaceConflict.name}".`
      );
      return;
    }
    submitCreate(
      {
        ...createBody(
          targetRepo,
          environment,
          "gcp",
          cluster,
          namespace,
          profile,
          selectionHandle
        ),
        projectId,
        projectNumber,
        region,
        ...choice
      },
      environment,
      "gcp"
    );
  };

  // The key and kubeconfig go to the local server, which sends them to GitHub.
  // The server checks the namespace, because only it knows the cluster.
  const createPluginCloudEnvironment = (
    profile: CredentialProfile,
    selectionHandle: string,
    environment: string,
    targetRepo: string
  ): void => {
    const entry = pluginClouds.read(profile);
    if (!entry.ok) {
      showFormError(entry.error);
      return;
    }
    submitCreate(
      {
        ...createBody(
          targetRepo,
          environment,
          profile.provider,
          "",
          entry.namespace,
          profile,
          selectionHandle
        ),
        scope: profile.scope,
        credential: profile.credential,
        secrets: entry.secrets,
        kubeconfig: entry.kubeconfig
      },
      environment,
      profile.provider
    );
    pluginClouds.clear();
  };

  const submitCreate = (
    body: Record<string, unknown>,
    environment: string,
    provider: CredentialProvider
  ): void => {
    creating = true;
    createButton.disabled = true;
    createButton.textContent =
      environmentInput.disabled ?
        "Saving environment…"
      : "Creating environment…";
    formStatus.style.display = "none";
    environments.showEnvironmentLanding();
    environments.hideTerminalBanners();
    operations.stopProgress();
    operations.renderProgress(
      optimisticOperation(
        "create",
        environment,
        provider,
        context.clock.now(),
        `${environmentInput.disabled ? "Updating" : "Creating"} ${environment}…`
      )
    );
    operations.focusPanel();

    createAbort = context.net.createAbort();
    void context.net
      .fetch(CREATE_ENVIRONMENT_OPERATION_PATH, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Radius-Mutation-Nonce": state.mutationNonce
        },
        body: JSON.stringify(body),
        ...(createAbort ? { signal: createAbort.signal } : {})
      })
      .then(async (response) => {
        let payload: unknown;
        try {
          payload = await response.json();
        } catch {
          throw new Error("Radius returned an invalid environment response.");
        }
        if (!response.ok || readString(payload, "error") !== "") {
          if (!scope.active) return null;
          const rendered = await operations.syncFailureOperation(payload);
          if (!rendered) {
            throw new Error(
              readString(payload, "error") ||
                "Could not start environment setup."
            );
          }
          return null;
        }
        if (readString(payload, "operationId") === "") {
          throw new Error("Radius did not return an environment operation.");
        }
        return payload;
      })
      .then(
        (payload) => {
          if (!scope.active) return;
          createAbort = null;
          if (payload === null) {
            restoreCreateButton();
            return;
          }
          operations.trackProgress(environment, provider, (operation) => {
            restoreCreateButton();
            operations.applyTerminal(operation);
          });
        },
        (error: unknown) => {
          if (!scope.active) return;
          createAbort = null;
          failCreate(
            error instanceof Error ?
              error.message
            : "Could not start environment setup. Please try again."
          );
        }
      );
  };

  scope.on(newEnvironment, "click", () =>
    environments.showEnvironmentForm({ name: "" })
  );
  scope.on(cancelEnvironment, "click", environments.showEnvironmentLanding);
  scope.on(createProfile, "click", (event) => {
    event.preventDefault();
    environments.showWizardStep(1);
    credentials.startWizardCreation();
  });
  scope.on(createButton, "click", createEnvironment);
  for (const provider of ["azure", "aws"] as const) {
    const select = context.dom.selectById(`${provider}-namespace-select`);
    const custom = context.dom.inputById(`${provider}-namespace-custom`);
    const controls: ReadonlyArray<
      readonly [
        DomInputElement | null,
        "change" | "input",
        (control: DomInputElement) => void
      ]
    > = [
      [select, "change", () => clearNamespaceError(provider)],
      [
        custom,
        "input",
        (control) => {
          if (
            select?.value === "__custom__" &&
            control.value !== "" &&
            !isKubernetesNamespace(control.value)
          ) {
            showNamespaceError(provider, false);
            return;
          }
          clearNamespaceError(provider);
        }
      ]
    ];
    for (const [control, event, handler] of controls) {
      if (control) {
        scope.on(control, event, () => handler(control));
      }
    }
  }

  if (state.activeSubtab === "credentials") {
    credentials.loadCredentialTable();
  } else {
    environments.loadEnvironmentTable();
  }
  if (queryValue(context.nav.search, "new") === "1") {
    // The namespace guard can only refuse a duplicate against environments it
    // has actually listed, and a deep link onto the credentials sub-tab opens
    // the create form without ever loading them. Load them here so the form is
    // never submittable against a listing that was never fetched.
    if (state.activeSubtab === "credentials") {
      environments.loadEnvironmentTable();
    }
    environments.showEnvironmentForm({
      name: queryValue(context.nav.search, "name"),
      profile: queryValue(context.nav.search, "profile")
    });
  }
  operations.resumeProgress();

  return () => {
    createAbort?.abort();
    createAbort = null;
    operations.teardown();
    profiles.teardown();
    credentials.teardown();
    confirmDialog?.teardown();
    environments.teardown();
    discovery.teardown();
    scope.teardown();
  };
}
