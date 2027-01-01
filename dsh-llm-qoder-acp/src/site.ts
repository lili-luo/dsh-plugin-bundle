/**
 * China and international Qoder sites use separate CLI distributions, config
 * directories, credential files, and billing realms. One plugin instance serves
 * one site so logins, model catalogs, credits, and risk-control counters never
 * cross between `qodercn` (`~/.qoder-cn`) and `qoder` (`~/.qoder`).
 * @module dsh-llm-qoder-acp/site
 */

/** Site ids the plugin mounts. `cn` is the default provider. */
export const SITES = ['cn', 'intl'] as const
/** One Qoder login realm. */
export type QoderSite = typeof SITES[number]

/** Everything that differs between the two official Qoder CLI sites. */
export interface SiteProfile {
  id: QoderSite
  /** Model-picker provider route id. */
  provider: string
  /** Model-picker group label. */
  displayName: string
  /** Typert service key. */
  serviceName: string
  /** Directory name under `$DSH_HOME/storages` for DSH-owned session state. */
  cacheDirName: string
  /** Executable names searched on PATH and in `entrySubdir`, in priority order. */
  binaryNames: readonly string[]
  /** Official entry-shim subdirectory under the user home (`~/.qoder-cn/entry` or `~/.qoder/entry`). */
  entrySubdir: string
  /** Default CLI config subdirectory under `$HOME`. */
  defaultConfigSubdir: string
  /** Environment variable overriding the CLI global config directory. */
  configDirEnv: string
  /** Qoder home environment variable. */
  homeEnv: string
  /** Plain-file credential storage flag forced for isolated multi-account homes. */
  forceFileStorageEnv: string
  /** Opt-in flag unlocking real token counts in Qoder CLI 1.2.4+ telemetry (`Mj`/`OQA`). */
  exposeTokenUsageEnv: string
  /** Personal Access Token environment variable. */
  patEnv: string
  /** Service Account Key environment variable. */
  sakEnv: string
  /** Namespace prefix used by the ACP agent in `_meta` keys (`qodercn` or `qoder`). */
  metaNamespace: 'qodercn' | 'qoder'
  /** Key of this realm inside `qoder_oauth_creds.json` `accounts`. */
  regionKey: 'cn' | 'global'
  /** Interactive login command name (`qodercn` or `qoder`). */
  loginCommandName: string
  /** Human-readable installation and first-login guidance. */
  installHint: string
}

/** Official Qoder site profiles (`@qodercn-ai/qoderclicn` vs `@qoder-ai/qodercli`). */
export const SITE_PROFILES: Record<QoderSite, SiteProfile> = {
  cn: {
    id: 'cn',
    provider: 'qoder',
    displayName: 'Qoder CN',
    serviceName: 'qoderAcp',
    cacheDirName: 'qoder-acp',
    binaryNames: ['qodercn', 'qoderclicn'],
    entrySubdir: '.qoder-cn/entry',
    defaultConfigSubdir: '.qoder-cn',
    configDirEnv: 'QODERCN_CONFIG_DIR',
    homeEnv: 'QODERCN_HOME',
    forceFileStorageEnv: 'QODERCN_FORCE_FILE_STORAGE',
    exposeTokenUsageEnv: 'QODERCN_EXPOSE_TOKEN_USAGE',
    patEnv: 'QODERCN_PERSONAL_ACCESS_TOKEN',
    sakEnv: 'QODERCN_SERVICE_ACCOUNT_KEY',
    metaNamespace: 'qodercn',
    regionKey: 'cn',
    loginCommandName: 'qodercn',
    installHint: 'Install Qoder CLI CN (`npm i -g @qodercn-ai/qoderclicn` or the installer from https://qoder.com.cn), then click Sign in in Settings → Qoder CN to authorize via browser link (中文：安装 Qoder CN CLI 后在「设置 → Qoder CN」点击登录生成浏览器授权链接完成登录)',
  },
  intl: {
    id: 'intl',
    provider: 'qoder-intl',
    displayName: 'Qoder Intl',
    serviceName: 'qoderIntlAcp',
    cacheDirName: 'qoder-intl-acp',
    binaryNames: ['qoder', 'qodercli'],
    entrySubdir: '.qoder/entry',
    defaultConfigSubdir: '.qoder',
    configDirEnv: 'QODER_CONFIG_DIR',
    homeEnv: 'QODER_HOME',
    forceFileStorageEnv: 'QODER_FORCE_FILE_STORAGE',
    exposeTokenUsageEnv: 'QODER_EXPOSE_TOKEN_USAGE',
    patEnv: 'QODER_PERSONAL_ACCESS_TOKEN',
    sakEnv: 'QODER_SERVICE_ACCOUNT_KEY',
    metaNamespace: 'qoder',
    regionKey: 'global',
    loginCommandName: 'qoder',
    installHint: 'Install Qoder CLI (`npm i -g @qoder-ai/qodercli` or the installer from https://qoder.com), then click Sign in in Settings → Qoder Intl to authorize via browser link (中文：安装 Qoder CLI 后在「设置 → Qoder Intl」点击登录生成浏览器授权链接完成登录)',
  },
}

/**
 * Resolve a site id. Anything other than `intl` stays on the China profile.
 * @param site - configured site id.
 * @returns the profile.
 */
export function siteProfile(site: string | undefined): SiteProfile {
  return site === 'intl' ? SITE_PROFILES.intl : SITE_PROFILES.cn
}

/**
 * Force site-scoped child environment invariants: plain file credential
 * storage inside the account's config dir (so keychain prompts never block
 * headless ACP workers and each account directory owns its login), and lazy
 * MCP loading disabled so injected DSH tools load as first-class tools.
 * Call after account overlays so account env cannot undo these defaults.
 * @param env - environment about to be passed to the CLI.
 * @param site - instance site.
 * @returns a copy with the site environment applied.
 */
export function withSiteEnvironment(env: NodeJS.ProcessEnv, site: string | undefined): NodeJS.ProcessEnv {
  const profile = siteProfile(site)
  return {
    ...env,
    [profile.forceFileStorageEnv]: 'true',
    [profile.exposeTokenUsageEnv]: env[profile.exposeTokenUsageEnv] ?? '1',
    QODER_MCP_LAZY: undefined,
    QODERCN_MCP_LAZY: undefined,
  }
}
