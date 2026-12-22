// window.Attest — App Attest + DeviceCheck (bd med-o7zq.16), for local mode's
// anonymous trial AI (web/cloud/js/local-trial.js).
//
// Only the iOS app shell has it. The web impl reports unsupported, so callers
// branch on isSupported(), never on the platform.
//
// ios ops, answered by ios/App/Attest.swift (local mode only, never while the
// lock holds — Shell.swift answers "locked"):
//   status()                       → { supported, base, attested }: supported is
//                                    false on the Simulator and old devices; base
//                                    is the trial host; attested: the current key
//                                    was attested once (Apple allows only once)
//   enroll(challenge)              → { keyId, attestation, deviceToken, pass? }
//                                    (base64) for the current key, or a new one
//                                    once it was attested; pass: the trial pass
//                                    an earlier install kept in the Keychain
//   setPass(pass)                  → null; keeps the server's trial pass in the
//                                    Keychain (survives a reinstall, this device
//                                    only, bd med-o7zq.26); '' deletes it
//   assert(challenge, bodySha256)  → { keyId, assertion } (base64); rejects
//                                    "no_key" when there is no usable key (enroll again)
// android ops (bd med-nt9p.32.8.4), answered by android/.../Attest.kt in local
// mode only (an account page gets "unsupported: <op>"): the same four, over a
// Keystore P-256 key and a Play Integrity standard request instead of App
// Attest + DeviceCheck:
//   status()                       → { supported, base, attested }: supported is
//                                    false without Play services or in a build
//                                    with no Play Integrity project (forks, QA)
//   enroll(challenge)              → { kind: 'android', keyId, publicKey,
//                                    integrityToken, pass? }: publicKey is the
//                                    key's SPKI DER (base64), keyId base64url
//   setPass(pass), assert(…)       → as ios; the assertion is counter ‖ signature
// The android impl also carries copy: this platform's lines of the trial
// consent text (features/trial-consent.js, which holds the iPhone's).
// challenge and bodySha256 are standard base64. The replies mean something
// only to our server's /api/attest routes: the key proves a genuine app
// install, not that the user meant a given request.
//
// Load order: after native/index.js.
(function () {
    'use strict';

    var foundation = window.Attest && window.Attest.__native;
    if (!foundation || typeof foundation.registerImpl !== 'function') {
        throw new Error('native/attest.js: native/index.js must load first');
    }

    foundation.registerImpl('Attest', 'web', {
        isSupported: function () { return false; },
    });
    foundation.registerImpl('Attest', 'ios', {
        isSupported: function () { return true; },
        status: function () { return foundation.call('attest.status'); },
        enroll: function (challenge) { return foundation.call('attest.enroll', { challenge: challenge }); },
        assert: function (challenge, bodySha256) {
            return foundation.call('attest.assert', { challenge: challenge, bodySha256: bodySha256 });
        },
        setPass: function (pass) { return foundation.call('attest.setPass', { pass: pass }); },
    });
    // The same ops as ios, plus this platform's consent copy (bd med-nt9p.32.8.4).
    var ios = foundation.getImpl('Attest', 'ios');
    foundation.registerImpl('Attest', 'android', {
        isSupported: ios.isSupported,
        status: ios.status,
        enroll: ios.enroll,
        assert: ios.assert,
        setPass: ios.setPass,
        copy: {
            // Approved word for word (bd med-w6gx.43): never reword it here.
            health: 'Health Connect',
            deviceCheck: 'Google Play Integrity confirms this is the real app on a real phone. It gets no health data.',
            trialCount: 'To count the trial without an account, our server stores a random install id (a key this app made on this phone, confirmed by Google Play Integrity), a code that links a reinstall to the same trial, and how many requests and seconds of calls this phone’s trial has used. The code is kept in the app’s storage, which your phone’s Google backup includes. Google Play may keep a mark that this phone had its trial.',
        },
    });
})();
