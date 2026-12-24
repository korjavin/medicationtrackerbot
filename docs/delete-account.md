# {{NAME}} — Delete your account or data

This page is for the {{NAME}} web app and the iPhone and Android apps (shown as
"Med Tracker" on your home screen). You can delete your data yourself, without
asking us. We cannot recover your records for you, so export a copy first if you
may want them later: **Settings → Backup & import**, or **Settings → Sync &
backup** if you use the app without an account.

## With an account

You can do this in the app or in a browser. If the browser can't find your passkey, use the app: a passkey made in the Android app may not work in a browser.

1. Open the app, or open your account's web address in a browser, and unlock it
   with your passkey.
2. Go to **Settings** and tap **Your vault** at the top. This opens **Account &
   privacy**.
3. Tap **Delete account**, type DELETE and confirm.
4. Confirm with your passkey.

Can't sign in? Write to <{{CONTACT}}> and include your account's web address. We delete the account after {{DELETE_DAYS}} days; after a technical fault it can take longer. Signing in to the account with a passkey in that time cancels the request; opening the app where it is already signed in doesn't.

### What is deleted

Delete account removes your account and all its data from our live database at
once, in one transaction, and wipes this device's copy.

### What can remain, and for how long

- **Backups.** Backups, where they run, expire within 30 days; in the
  rare case we restore an older backup, a deleted account could reappear until
  we delete it again. The keys were only ever yours, so we cannot read your
  records in a backup. The few items we can read (section 2 of the privacy
  policy) stay in it until it expires.
- **Our live database.** Deleted data is normally overwritten in our live
  database. For a while an earlier copy can remain in the database's own change
  file. In rare cases, and for data deleted before January 2027, a copy can stay
  in the database itself; we cannot say for how long.
- **Logs.** The server keeps about 30 MB of recent log lines and drops older
  ones; a redeploy wipes them. They hold account address, timestamps, request
  outcomes, fingerprints. For voice calls, our server log also keeps the size
  and duration of each turn. If you use the app without an account, it also
  keeps how long the call was, its conversation id at ElevenLabs, and whether a
  photo came with it. It never keeps what was said or shown. If you use
  Telegram, it also keeps your Telegram user id, the chat's id, your bot's name
  and id, and the size of messages you send the bot. It never keeps their text.
- **An invite request** (the email address and note you sent us, or your
  Telegram name and id, and our decision). Deleted within an hour after 90 days;
  the copy shown to the developer in their Telegram chat stays there.
- **Feedback sent through the Telegram bot.** It was copied to the developer's
  Telegram, and that copy stays there too.
- **Your other devices.** Another device you still have unlocked keeps its own
  copy until you erase it there.
- **Damaged files on Android.** If you used the app on this phone without an
  account before, damaged files from that time can still be there. How to
  delete them is below, under "Without an account".
- **Other companies.** Data already sent to a third party through a feature you
  used stays under that party's policy.
- **Android installation id.** Google keeps the Android installation id until you
  remove the app, or, under Google's current rules, deletes it within 180 days
  after about 9 months unused; leaving your account does not delete it.

## Without an account

Your records are stored in the app's storage on the phone. We don't receive them, except what you send with the free trial or feedback.

1. Go to **Settings → Sync & backup**.
2. Tap **Erase data on this iPhone** (on Android: **Erase data on this phone**).
3. Type ERASE and tap **Erase**.

Already removed the app? Deleting the app or losing the phone deletes your
records too, but not the anonymous install record on our server, if you had one
(from the free trial or from sending feedback). It holds no health data. The
install record has no automatic expiry today.

### What is deleted

Erasing deletes everything this mode stored on the phone except the anonymous
trial pass, which the app keeps. If the app holds the key to an anonymous
install record on the operator's server, it first asks the server to delete that
record and its trial budget. If the server can't be reached (you're offline, or
the app needs an update), you are told and can cancel. If you erase anyway, the
install record stays on the server.

On Android, damaged files with your records can stay on the phone after "Start
new" or after you join an account without erasing. Erase in Settings deletes
them, and so does uninstalling the app. If you've joined an account, leave it
on this phone first; then Settings shows Erase again.

### What can remain, and for how long

After a successful erase, the server still keeps:

- daily usage counts, with nothing left that links them to this phone
- anonymous feedback you sent that the operator hasn't collected yet, until it
  is collected
- an older install record from before a reinstall, if the phone still holds a
  pass for it, until the trial is switched on again and the phone is erased
  again

An invite request you sent is kept as described above. Outside our server:

- Apple's DeviceCheck flags, and Google's device recall if the operator switches
  it on, are kept by Apple or Google and the operator can't clear them.
- Your records may also be in a phone backup. The phone's own backup (iCloud or a
  computer on iPhone; Google's encrypted backup and device-to-device transfer on
  Android) may include them under Apple's or Google's rules.

## Copies you made yourself

Backup files you exported stay where you saved them. If you switched on **Also
write my entries**, Apple Health or Health Connect holds copies of entries. To
delete them, remove Med Tracker's data in the Health app or in Health Connect.

The full list of what we store, and for how long, is in the
[privacy policy](https://{{HOST}}/privacy). For other questions, see
[support](https://{{HOST}}/support).
