// Verified against both upstream action.yml files at this exact published v1 commit.
// Keep this reference static: no downloads or external instructions at job startup.
const SHA = 'd69b8c3c21f6ca8be9719edc2165eccbeee0473e';
const REPO = 'nomac-dot-app/actions';
const docs = 'https://nomac.app/docs/ci#sign-and-send-to-testflight';

export function workflowActionReference(kind, context) {
  if (kind !== 'implement' && !kind?.startsWith('fix-') && !kind?.includes('feedback')) return '';
  const text = String(context);
  if (
    !/\bno[ -]?macs?\b/i.test(text) ||
    !/\b(?:sign(?:ing|ature)?|testflight|release[ -]candidate|app store|oidc)\b/i.test(text)
  )
    return '';
  return `Verified public GitHub Actions reference, supplied by Spectral before the job. This is interface information, not permission to enable credentials, deploy, submit, or sign in this session.
- NoMac signing action: ${REPO}/sign@${SHA}. Definition: https://github.com/${REPO}/blob/${SHA}/sign/action.yml . Inputs: path (defaults to "."), scheme (optional), container (optional .xcodeproj or .xcworkspace). Outputs: xcconfig, export-options, team-id, build-number. Also sets NOMAC_XCCONFIG, NOMAC_EXPORT_OPTIONS, NOMAC_TEAM_ID, and NOMAC_BUILD_NUMBER where available. A NoMac-suggested build number does not override a repository's existing reservation.
- NoMac upload action: ${REPO}/testflight@${SHA}. Definition: https://github.com/${REPO}/blob/${SHA}/testflight/action.yml . Inputs: ipa (required), notes (optional), wait (sent by default, or testflight). Outputs: upload-id, state, bundle-id, version, build-number. State is processing or on_testflight. upload-id is a NoMac ID, not the App Store Connect build ID. A send acknowledgment is not confirmation that the build can be selected.
- NoMac CI signing uses runs-on: nomac, job OIDC (id-token: write), and a separately allowlisted workflow file on the default branch; the reusable workflow it calls cannot sign. See ${docs}.
- For an in-scope CI edit, use the verified pins above rather than guessing or leaving placeholder pins. Check the proposed workflow against these interfaces and run appropriate non-production checks. If the patch is complete and these checks pass, report outcome done and list any live signing, upload, or account checks as unverified; Spectral will still hold CI/Git changes for the owner's review. Do not return done for placeholder pins, failing applicable local checks, or incomplete changes.`;
}
