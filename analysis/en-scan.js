const en = require('@ichmogle/electronegativity').default;

const severityList = [
    { name: 'HIGH', value: 10 },
    { name: 'SYNTAX', value: 20 },
    { name: 'MEDIUM', value: 30 },
    { name: 'HIGH_MAYBE', value: 40 },
    { name: 'MEDIUM_MAYBE', value: 50 }
];

function _getSeverityFromDescription(desc) {
    let best = null;

    for (const sev of severityList) {
        if (desc.includes(sev.name)) {
            if (best === null || sev.value > best.value) {
                best = sev;
            }
        }
    }

    return best ?? { name: 'NONE', value: 100 };
}

function _updateResultSeverity(result, desc) {
    const found = _getSeverityFromDescription(desc);

    if (!result.CSPSeverity) {
        result.CSPSeverity = found.name;
        result._CSPSeverityValue = found.value;
    } else {
        if (found.value < result._CSPSeverityValue) {
            result.CSPSeverity = found.name;
            result._CSPSeverityValue = found.value;
        }
    }
}


async function electronegativityScan(directory, release, first_party_modules) {
    const custom_scan_options = [
        // 1. "Only load secure content":
        'HTTPResourcesJavascriptCheck', 'HTTPResourcesHTMLCheck',
        'FTPResourcesJavascriptCheck', 'FTPResourcesHTMLCheck',
        'WSResourcesJavascriptCheck', 'WSResourcesHTMLCheck',

        // 2. "Do not enable Node.js integration for remote content":
        'NodeIntegrationHTMLCheck',
        'NodeIntegrationJSCheck',

        // 3. "Enable Context Isolation":
        'ContextIsolationJSCheck',

        // 4. "Enable process sandboxing":
        'SandboxJSCheck',

        // 5. "Handle session permission requests from remote content":
        'PermissionRequestHandlerGlobalCheck',

        // 6. "Do not disable webSecurity":
        'WebSecurityHTMLCheck', 'WebSecurityJSCheck',

        // 7. "Define a Content Security Policy":
        'CSPGlobalCheck',

        // 8. "Do not enable allowRunningInsecureContent":
        'InsecureContentHTMLCheck', 'InsecureContentJSCheck',

        // 9."Do not enable experimental features":
        'ExperimentalFeaturesHTMLCheck', 'ExperimentalFeaturesJSCheck',

        // 10. "Do not use enableBlinkFeatures":
        'BlinkFeaturesJSCheck', 'BlinkFeaturesHTMLCheck',

        // 11. "Do not use allowpopups for WebViews":
        'AllowPopupsHTMLCheck',

        // 12. "Verify WebView options before creation":
        'NodeIntegrationAttachEventJSCheck', 'InsecureOptionsAttachEventJSCheck',

        // 13. "Disable or limit navigation":
        'LimitNavigationGlobalCheck',

        // 14. "Disable or limit creation of new windows":
        'LimitWindowCreationGlobalCheck',

        // 15. "Do not use shell.openExternal with untrusted content":
        'OpenExternalJSCheck',

        // 17. "Validate the sender of all IPC messages":
        'IPCMessageValidationJSCheck',

        // 18. "Avoid usage of the file:// protocol and prefer usage of custom protocols":
        'FileProtocolJavascriptCheck', 'FileProtocolHTMLCheck',

        // 20. "Do not expose Electron APIs to untrusted web content":
        'ElectronAPIExposureJSCheck',

        // Was part of the Security Checklist in the past
        'RemoteModuleJSCheck',

        // CVE checks
        'CVE_2018_1000006_JSCheck',
        'CVE_2018_1000136_JSCheck',
        'CVE_2018_1000136_HTMLCheck',
        'CVEContextBridgeJSCheck',
        'CVE_2020_26272_JSCheck',
        'CVE_2022_21718_JSCheck',
        'CVE_2023_23623_JSCheck', 'CVE_2023_23623_HTMLCheck',
        'CVE_2024_46993_JSCheck',

        // Other potentially interesting checks
        'CustomArgumentsJSCheck', 'CustomArgumentsJSONCheck',
        'DangerousFunctionsJSCheck'
    ];

    const en_result = await en({
        input: directory,
        customScan: custom_scan_options,
        electronVersionOverride: release.electron_version,
        includeCVEs: true,
        includeDirectories: first_party_modules
    });

    const errors = [];
    for (const error of en_result.errors) {
        errors.push(error);
    }

    const result = {};
    const cve_info = new Set();
    for (const issue of en_result.issues) {
        switch (issue.id) {
            // 1. "Only load secure content":
            case 'HTTP_RESOURCES_HTML_CHECK':
            case 'HTTP_RESOURCES_JS_CHECK':
            case 'FTP_RESOURCES_HTML_CHECK':
            case 'FTP_RESOURCES_JS_CHECK':
            case 'WS_RESOURCES_HTML_CHECK':
            case 'WS_RESOURCES_JS_CHECK':
                result['loadingInsecureContent'] = true;
                break;

            // 2. "Do not enable Node.js integration for remote content":
            case 'NODE_INTEGRATION_HTML_CHECK':
            case 'NODE_INTEGRATION_JS_CHECK':
                result['nodeIntegration'] = true;
                break;

            // 3. "Enable Context Isolation":
            case 'CONTEXT_ISOLATION_JS_CHECK':
                result['contextIsolation'] = false;
                break;

            // 4. "Enable process sandboxing":
            case 'SANDBOX_JS_CHECK':
                result['sandbox'] = false;
                break;

            // 5. "Handle session permission requests from remote content":
            case 'PERMISSION_REQUEST_HANDLER_GLOBAL_CHECK':
                result['permissionRequestHandler'] = false;
                break;

            // 6. "Do not disable webSecurity":
            case 'WEB_SECURITY_HTML_CHECK':
            case 'WEB_SECURITY_JS_CHECK':
                result['webSecurity'] = false;
                break;

            // 7. "Define a Content Security Policy":
            case 'CSP_GLOBAL_CHECK':
                if (issue.description.includes('No CSP has been detected') || issue.description.includes('Failed to parse')) {
                    result['noCSP'] = true;
                } else {
                    result['insecureCSP'] = true;
                    _updateResultSeverity(result, issue.description);
                }
                break;

            // 8. "Do not enable allowRunningInsecureContent":
            case 'INSECURE_CONTENT_HTML_CHECK':
            case 'INSECURE_CONTENT_JS_CHECK':
                result['allowRunningInsecureContent'] = true;
                break;

            // 9."Do not enable experimental features":
            case 'EXPERIMENTAL_FEATURES_HTML_CHECK':
            case 'EXPERIMENTAL_FEATURES_JS_CHECK':
                result['experimentalFeatures'] = true;
                break;

            // 10. "Do not use enableBlinkFeatures":
            case 'BLINK_FEATURES_HTML_CHECK':
            case 'BLINK_FEATURES_JS_CHECK':
                result['enableBlinkFeatures'] = true;
                break;

            // 11. "Do not use allowpopups for WebViews":
            case 'ALLOWPOPUPS_HTML_CHECK':
                result['allowpopups'] = true;
                break;

            // 12. "Verify WebView options before creation":
            case 'NODE_INTEGRATION_ATTACH_EVENT_JS_CHECK':
            case 'INSECURE_OPTIONS_ATTACH_EVENT_JS_CHECK':
                result['insecureWebViewOptions'] = true;
                break;

            // 13. "Disable or limit navigation":
            case 'LIMIT_NAVIGATION_GLOBAL_CHECK':
                result['limitNavigation'] = false;
                break;

            // 14. "Disable or limit creation of new windows":
            case 'LIMIT_WINDOW_CREATION_GLOBAL_CHECK':
                result['limitWindowCreation'] = false;
                break;

            // 15. "Do not use shell.openExternal with untrusted content":
            case 'OPEN_EXTERNAL_JS_CHECK':
                result['openExternal'] = true;
                break;

            // 17. "Validate the sender of all IPC messages":
            case 'IPC_MESSAGE_VALIDATION_JS_CHECK':
                result['ipcMessageValidation'] = false;
                break;

            // 18. "Avoid usage of the file:// protocol and prefer usage of custom protocols":
            case 'FILE_PROTOCOL_JS_CHECK':
            case 'FILE_PROTOCOL_HTML_CHECK':
                result['fileProtocol'] = true;
                break;

            // 20. "Do not expose Electron APIs to untrusted web content":
            case 'ELECTRON_API_EXPOSURE_JS_CHECK':
                result['electronAPIExposure'] = true;
                break;

            case 'CVE_2018_1000006_JS_CHECK':
            case 'CVE_CONTEXT_BRIDGE_JS_CHECK':
            case 'CVE_2022_21718_JS_CHECK':
            case 'CVE_2024_46993_JS_CHECK':
            case 'CVE_2018_1000136_JS_CHECK':
            case 'CVE_2018_1000136_HTML_CHECK':
                cve_info.add(issue.id);
                break;

            case 'CVE_2023_23623_JS_CHECK':
            case 'CVE_2023_23623_HTML_CHECK':
                if (issue.description.includes('unafe-eval')) {
                    cve_info.add('CVE_2023_23623_CHECK_UNSAFE_EVAL');
                } else if (issue.description.includes('script-src')) {
                    cve_info.add('CVE_2023_23623_CHECK_SCRIPT_SRC');
                }
                break;

            case 'CVE_2020_26272_JS_CHECK':
                cve_info.add('CVE_2020_26272_JS_CHECK');
                break;

            case 'REMOTE_MODULE_JS_CHECK':
                cve_info.add('CVE_2020_26272_JS_CHECK');
                result['enableRemoteModule'] = true;
                break;

            case 'CUSTOM_ARGUMENTS_JS_CHECK':
            case 'CUSTOM_ARGUMENTS_JSON_CHECK':
                result['customArguments'] = true;
                break;

            case 'DANGEROUS_FUNCTIONS_JS_CHECK':
                result['dangerousFunctions'] = true;
                break;

            default:
                console.log('Unknown option:', issue.id, ': ', issue.description);
                break;
        }
    }
    return [result, cve_info, errors];
}

module.exports = {
    electronegativityScan
};