package com.example.medtracker

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.widget.LinearLayout

/**
 * Health Connect's "why does this app need access" screen (bd med-nt9p.8):
 * opened by Health Connect (ACTION_SHOW_PERMISSIONS_RATIONALE) and by Android
 * 14's permission usage link (VIEW_PERMISSION_USAGE, the manifest alias). It
 * must reach the privacy policy — the same document the iOS app links, on the
 * base host. A build with no base domain (forks, local) shows the text only.
 */
class PermissionsRationaleActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // On the native token mirror (bd med-ckm5.14, Wg.kt): title, one paragraph, Privacy policy as a ghost.
        val privacy = PRIVACY_POLICY?.let { url ->
            wgButton(R.style.Widget_Wg_Button_Ghost, "Privacy policy") {
                try {
                    startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).addCategory(Intent.CATEGORY_BROWSABLE))
                } catch (e: ActivityNotFoundException) {
                }
            }.apply { layoutParams = LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT) }
        }
        val column = wgStack(
            20,
            wgText(R.style.Widget_Wg_Text_Title, "Health Connect access"),
            wgText(
                R.style.Widget_Wg_Text_Lede,
                // bd med-8f4s.4: copy approved with the write-back; true with the switch off and on.
                // bd med-nt9p.74: true without an account (nothing syncs) and with one.
                "When you switch on the Health Connect import in Settings, Med Tracker reads your blood " +
                    "pressure, weight, sleep, workouts, steps, heart rate and blood oxygen, only while the app " +
                    "is open. These records are kept in the app on this phone. If you use an account, they are " +
                    "encrypted on the phone before they sync. Features you turn on yourself, such as AI, voice " +
                    "calls or Telegram, can send some of them to those services. Med Tracker writes to Health " +
                    "Connect only if you also switch on “Also write my entries”. The blood pressure entries (with the pulse you noted), weight entries, " +
                    "and the workouts you complete in the app (start, end and type only, no exercises, sets or weights) that you " +
                    "add or change on this phone are then copied to Health Connect, where apps you allow can " +
                    "read them. It never writes back what it imported. Turning it off stops copying and " +
                    "updates; copies already in Health Connect stay until you delete them there. You can turn " +
                    "access off at any time in Health Connect → App permissions.",
            ),
            *listOfNotNull(privacy).toTypedArray(),
        ).apply { setPadding(dp(24), dp(24), dp(24), dp(24)) }
        setContentView(wgScroll(column).apply { fitsSystemWindows = true })
    }

    companion object {
        /** docs/privacy-policy.md on the base host, as ios/App/App.swift links it; null with no base domain. */
        val PRIVACY_POLICY: String? = BuildConfig.BASE_DOMAIN.takeIf { it.isNotEmpty() }?.let { "https://$it/privacy" }
    }
}
