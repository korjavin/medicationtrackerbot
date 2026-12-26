# {{NAME}} — Privacy Policy

Effective 2026-12-26. This policy covers the {{NAME}} web app at
`{{HOST}}` and the {{NAME}} iPhone and Android apps (shown as
"Med Tracker" on your home screen), which open the same web app. "We" is the
operator of that service. The policy is written by category: what kind of data
exists, who can read it, and how long it stays. Feature details change often;
these categories do not, and a new feature only changes this page if it
creates a new category of data leaving your device.

## The short version

- **Your health records are end-to-end encrypted.** They are encrypted on your
  device with keys that exist only on your devices. Our server stores
  ciphertext. We cannot read those encrypted records, and we cannot recover them
  for you if you lose every device and your recovery material. What an optional
  feature sends leaves this encryption (below and section 3).
- **No ads, no tracking, no analytics, nothing sold.** There is no advertising
  or analytics code in the app, and we do not sell or share data for
  marketing.
- **We do see operational metadata** that an encrypted sync service needs: that
  your account exists, when devices sync, how large the encrypted blobs are,
  the IP address a request came from, when a reminder should fire. Not the
  contents, with one exception: if you use Telegram reminders, the text of the
  next ones is stored on our server in a form we can read. It can include
  medicine names (section 3c).
- **Optional features send data off your device when you turn them on or use
  them**: AI, voice, Telegram, AI-assistant connectors, food lookups, imports,
  sharing, feedback. One thing is automatic for some accounts: while medicine
  names are checked in the US register, opening, naming or saving a medication
  sends its name to a drug database (section 3e says which accounts, and how to
  turn it off). Each category is
  listed below. In the app, with an account: **Settings → Account & privacy → What our server
  can see**.
- **You can use the app with no account at all.** In "Only on this device"
  mode nothing is synced and we receive nothing, unless you add your own
  provider key, switch on the free trial, or send us feedback or an invite
  request.
- **Deleting takes effect at once** in our live database, but a copy can remain
  there for a time (section 8); backups, where they run, expire within 30 days; a copy of your records exported to your
  device, or sent to a third party by a feature you used, is yours or theirs,
  not ours.

## Who we are, and how to reach us

{{NAME}} is a small, invite-only service run by {{OPERATOR}}. The server
runs in the European Union (Finland). Questions and requests about your data:
**Settings → Send feedback** inside the app (encrypted to the developer), or write to
<{{CONTACT}}>.

## Two ways to use the app

| | With an account | Only on this device |
|---|---|---|
| Where your records live | On each of your devices, synced through our server as ciphertext | In the app's storage on this phone only |
| What we receive | Ciphertext plus the operational metadata in section 2, and what the optional features send through our server (section 3) | Nothing, unless you use your own provider key, the free trial, feedback or an invite request (section 4) |
| Sync between devices, reminders sent through our server, Telegram, AI-assistant connectors, sharing | Yes | No |
| AI with your own key, free trial AI, on-device reminders, export and import | Yes | Yes |

## 1. Your health records

Everything you track — medications and doses, blood pressure, weight, food,
workouts, sleep, vitals, diary notes, anything imported from Apple Health or
Health Connect — is one **vault**.

- The vault is encrypted on your device before it is sent anywhere. The
  encryption key is generated on your device, is protected by your passkey,
  and never leaves your devices. The server stores the encrypted vault and
  cannot decrypt it. There is no operator key, no support back door.
- A decrypted copy stays on each unlocked device so the app works offline; it
  is under that device's protection (screen lock, the phone's own backup).
- Beside each encrypted record the server stores its **kind** (medication,
  blood pressure, diary, …) and an opaque record id, so devices can sync. Not
  its contents.
- Because only you hold the keys, **we cannot reset or recover your data**.
  Keep a recovery copy: **Settings → Backup & import → Save a backup** (without
  an account: **Settings → Sync & backup → Save a backup**).

## 2. What we do see: account and operational metadata

Running an encrypted sync service needs some metadata. This is the complete
list of categories; each is stored only as long as stated.

| Category | What it is | Kept |
|---|---|---|
| Account | That an account exists, its address (subdomain), creation date, your passkeys' public keys, and for each device whether it is a browser, an Android phone or an iPhone; if someone asked us to delete the account, the date of that request (section 8) | Life of the account; the date of a request until it is cancelled |
| Sync | When each device synced, the size of each encrypted blob, the IP address it came from, and each record's kind and id | Timestamps with the data; request logs per the log retention below |
| Reminders | When a reminder should fire, and an encrypted payload we cannot read (for Telegram reminders also the readable text until it is sent or you unlink Telegram, section 3c); for the phone apps, a push token issued by Apple or Google, held only for a content-free wake-up, not to carry reminder content. On Android, Google also issues the app an installation id together with the push token; it stays between the phone and Google, and we never receive it | The payload is erased when the reminder is sent and Telegram tap ids after 48 hours; the row with its fire and sent times stays with the account; a phone's push token until you choose "Use this phone without an account" or "Switch account" on that phone, delete the account, or Apple or Google report the token dead (if we cannot delete the token when you leave or switch, it stays until one of the other cases applies); an account keeps only its 10 most recently used tokens. Google keeps the Android installation id until you remove the app, or, under Google's current rules, deletes it within 180 days after about 9 months unused; leaving your account does not delete it. If a reminder at the last scheduled time in your latest plan goes to Telegram, our server saves a separate copy of its scheduled time to choose when to ask you to open the app. Cancelling that reminder leaves this copy in place. We remove it when our server accepts a new plan, you unlink Telegram, or about 90 days after we received the plan, whichever comes first. For plans already on our server when this feature started, we may use the last reminder still on file for that plan. A copy may remain in backups for up to 30 more days. |
| Hosted AI-assistant connector (if enabled) | The connector's credentials (access token and pairing key), stored encrypted under a server key; backups made before the conversion on 2026-10-25 hold the token in clear until they expire within 30 days | Until you disconnect it |
| Free trial | Usage counters, on the account or on the anonymous install record of section 4 | Account counters for the life of the account; install records have no automatic expiry today; erasing the data on the phone in the app deletes this phone's current record (section 4) |
| Telegram (if linked) | Your chat id and your bot's token, stored encrypted on the server under a server key (this is server-side encryption, not vault-grade) | Until you unlink |
| Messages waiting for your app | What you send your Telegram bot or import through it, and taps on its buttons, encrypted so that only your devices can open it, and when it arrived. While the assistant works on a message, also a random number for the open page doing that, how long it may take, and whether it has started to save or answer. | Until one of your unlocked devices has handled it, you delete it in the app (offered when a device can't open it), or the account is deleted; a copy can stay in our backups for up to 30 days |
| Invite request | The email address and note you sent us, or your Telegram name and id, and our decision | Deleted within an hour after 90 days; the copy shown to the developer in their Telegram chat stays there (section 3h) |
| Feedback | What is in the message box and what you attach, encrypted on your device to the developer; if you turn on "Attach the app log" in the iPhone or Android app, up to the last 200 lines of the app's diagnostic log and a short device header go the same way (app version, phone model and system version; on Android also the WebView version and the names of the phone's password and autofill services); the app version and feedback kind are readable. Feedback sent through the Telegram bot is handled differently (section 3h) | Until the developer collects it; the copy of Telegram feedback in the developer's chat stays there (section 3h) |
| Logs | Structured application logs: account address, timestamps, request outcomes, fingerprints. For voice calls, our server log also keeps the size and duration of each turn. If you use the app without an account, it also keeps how long the call was, its conversation id at ElevenLabs, and whether a photo came with it. It never keeps what was said or shown. If you use Telegram, it also keeps your Telegram user id, the chat's id, your bot's name and id, and the size of messages you send the bot. It never keeps their text. Secrets, provider keys, tokens and request bodies are never logged (enforced by tests). The reverse proxy's access log is off | Bounded by size, not time: the server keeps about 30 MB of recent log lines and drops older ones; a redeploy wipes them |

We do not build profiles, do not correlate metadata with content (your
records are encrypted; the few items we can read are listed above), and do not share this metadata with anyone except the service
providers in section 7, each for its own narrow job.

## 3. Optional features that send data off your device

Each category below is **off until you turn it on or use it** — with one
exception, the drug lookup in 3e, which is on for some accounts — sends **what is described
below**, not a copy of your vault, and is listed in the app, with an account,
under **Settings → Account & privacy → What our server can see**. Data sent
to another company is then under that company's privacy policy, which we do
not control.

**a. AI features** (describing a meal or an activity, meal and workout-sheet
photos, sorting exercises by muscle group, the assistant chat in Telegram).
What reaches the AI provider depends on the feature:

- **Meals:** your description, or the photo with its caption, and the names of
  up to 150 foods from your food list, so the AI can match them. This includes
  food messages and photos you send to the Telegram bot.
- **Workouts:** the activity you describe; the photo of a workout sheet, with
  the names in the plan it was printed from; the names of exercises the AI
  sorts by muscle group. When you add an exercise and leave its muscle group on
  Auto, its name is sent automatically if the app can't sort it by itself.
- **Assistant chat in Telegram:** your message, the last few messages and
  replies from the past hour, short notes the assistant saved about how you
  phrase things, and the records it looks up to answer you. These can be any of
  your records, such as blood pressure, weight, workouts, medications, food,
  sleep, heart rate, trackers or notes. If you import from Apple Health or
  Health Connect, that data is part of your records and can be sent too. When
  the assistant logs a meal from a description, that description and the names
  from your food list go to the AI provider, like a meal you type.

With **your own AI key**, these requests go directly from your device to the
provider you chose, not through our server. If you set only a photo key, that
is true only of photos. With the **free trial**, the same
content passes through our server to the AI provider we chose{{TRIAL_AI_COMPANY}}.
Our server passes it on and does not store it; the provider handles it under
its own terms and may keep it for a time. The app asks for your consent before
the first use of the trial, and you can withdraw it in Settings → AI &
integrations.

**b. Voice assistant.** Your voice and the transcript go to the voice provider
(ElevenLabs), through your own ElevenLabs account or, without your own key, ours.
The answers are written by an AI model, which gets the conversation so far each
time you speak. To answer you, the assistant looks up any of your records, such
as blood pressure, weight, workouts, medications, food, sleep, heart rate,
trackers or notes, including data imported from Apple Health or Health Connect.
**Both ElevenLabs and the AI provider get what it looks up, even the parts it
doesn't say aloud.** When the assistant logs a meal from a description, that
description and the names from your food list go to the AI provider, like a meal
you type.

With an account, each turn passes through our server to your device, and from
there to your AI provider or, without your own AI key, through our server to
ours. Without an account, our server sends each turn to our AI provider itself.
Our server can see the conversation and the records in it while they pass
through, and does not store them.

Without your own ElevenLabs key, calls run in our ElevenLabs account. The
recording is not saved. The transcript is kept there for about 1 day, and we
could open it in that time. Beyond that, ElevenLabs handles it under its own
terms and may keep it for a time. With your own key, calls run in your account,
and its settings decide what is kept. ElevenLabs may keep the recording and the
transcript there with no end date unless you change that in your account.
Without an account, calls always run in ours. After a trial call without an
account, our server asks ElevenLabs how long it lasted. The reply contains the
transcript; our server reads only the call's status and length and keeps nothing
else.

A photo you send during a call goes, with the conversation so far, to the AI
provider that handles photos, not to ElevenLabs. With an account, your device
keeps it in memory and sends it with the next turn, directly to your own AI
provider or through our server to ours. Without an account, our server holds it
in memory only until it is answered or the call ends. There is no way to make a
voice call to a third party end-to-end encrypted.

**c. Telegram.** If you link your own Telegram bot, reminder and message text
passes through our server to Telegram in the clear (a chat bot cannot be
end-to-end encrypted). This includes the assistant's answers, with any health
data in them. The text of a coming Telegram reminder is stored on our server in
a form we can read until it is sent or you unlink Telegram; with detailed
reminders it includes medication names. It can stay longer, for example if
our server is down or can't update its database. A copy can remain in our backups until
they expire, within 30 days. If the reminder repeats, the text for
the repeat is kept the same way until it is sent or the dose is
recorded. We keep only opaque ids for 48 hours so a tap on "Taken" still works. A
message you send the bot is sealed to your devices the moment it arrives and
is never stored unsealed. Telegram keeps the chat under its own policy.

**d. AI-assistant connectors** (letting Claude or ChatGPT read your records).
The **local connector** runs on your own computer and reaches your unlocked
app through a blind pipe: we see sizes and timing, never content. The
**hosted connector**, which you must switch on separately, runs on our server
and handles each query and answer in memory while it is enabled; the only
thing stored is the connector's own credentials (section 2), until you
disconnect it. A connected assistant can look up any of your records, including
data imported from Apple Health or Health Connect, and the company behind it
gets what it looks up. When it logs a meal from a description, that description
and the names from your food list go to your AI provider or, on the free trial,
ours, like a meal you type.

**e. Lookups.** Food search terms and barcodes go to a food database — ours,
through our server, unless you set your own, in which case they go directly
there. Medicine names are checked in the register set in **Settings → Features
→ Check names in**:

- **US register:** the name goes through our server to RxNav, a U.S. National
  Library of Medicine service (part of NIH), to normalise the name. **This
  happens automatically whenever you open a medication, enter its name or save
  it with an account.** The id and standard name it returns are kept with the
  medication in your vault.
- **EU register:** the name is checked on your phone, against a list from the
  European Medicines Agency, when you press "Check name". The name is not sent
  to us or to anyone else. With an account, the list itself is downloaded from
  our server, and kept on the phone when the browser allows it; this shows us
  that you use the EU list, not which medicine you checked.

An account uses the US register unless one of these is true: EU register was
picked; the account finished the first-run screen having never held a
medication, with no register stored yet; or its records were moved in from the
app used without an account, either into an empty account or replacing the
records the account had. In the last two cases it starts on the EU register,
and no name goes to RxNav unless you pick US register or restore a backup that
means US register. A US register you had already picked stays: in the account
through first run, and on the phone through the move. Moving records in over an
account's own replaces its register too, even if US register was picked there;
merging them into the account keeps the account's register, whatever was picked
on the phone.
Restoring a backup over your records takes the register stored in that backup;
a backup with none means US register. You can switch at any time. Without an
account no name is sent, whichever register is picked. We do not store or log
either kind of lookup.

**f. Imports.** A Mi Band backup you send to the Telegram bot is parsed on our
server in a temporary file. The result is sealed so only your own devices can
open it, and the temporary file is deleted when the import finishes. Your app
then adds it to your vault.

**g. Sharing.** A workout plan or gym you share by link is stored encrypted on
our server and deleted within an hour after 30 days; the key is in the link
itself and never reaches us.
Anyone with the link can read the plan.

**h. Feedback and invite requests** are in section 2. An invite request's
address and note (or your Telegram name and id) are copied to the developer's
own Telegram chat for review and stay there; our decision reaches you by email
(approval or decline) or through the bot. Feedback sent through the Telegram
bot, rather than the in-app form, is handled by our server in the clear and
copied to the developer's Telegram the same way.

## 4. Only on this device (iPhone and Android apps, no account)

If you choose **Only on this device**, there is no account and nothing syncs.
Your records are stored in the app's storage on the phone, protected by the
phone's lock. We don't receive them, except what you send with the features
below, and we cannot recover them: deleting the app
or losing the phone deletes them, so export a copy regularly. The phone's own
backup (iCloud or a computer on iPhone; Google's encrypted backup and
device-to-device transfer on Android) may include them under Apple's or
Google's rules.

**Damaged files on Android.** If the file with your records gets damaged, for
example because the phone is full, the app may not be able to open it any more.
Where it can, it then moves the file aside instead of deleting it, so that a
later version may be able to recover your records. If it can repair the file,
it keeps at most the damaged part that it cut off. Both can still hold your
records, and both stay in the app's private storage on your phone until you use
Erase in Settings or uninstall the app. "Start new" doesn't delete them, and
neither does joining an account, unless you choose "Join and erase". They
aren't part of Android's backups, and we don't receive them.

In this mode three things can leave the phone, each your choice:

- **Your own provider keys** (AI, food database): requests go directly from
  the phone to that provider.
- **The free trial**, which gives the AI, food and voice features of section 3
  without an account. It is anonymous: our server keeps an **install record**,
  not a person — a device-generated key, usage counters, the platform and a
  hash of the trial pass — and keeps no prompts, photos or health data. After a
  voice call, our ElevenLabs account keeps the transcript for about 1 day
  (section 3b). To tell
  installs apart the app uses Apple App Attest and DeviceCheck on iPhone and
  one Google Play Integrity token on Android; no health data and no account
  are involved. The install record has no automatic expiry today; erasing the
  data on the phone (below) deletes this phone's current record. It holds no health data.
- **Feedback and invite requests**, which reach us as in section 2. Sending
  feedback from this mode creates the same anonymous install record, without
  the trial.


**Settings → Sync & backup → Erase data on this iPhone** (on Android: **Erase
data on this phone**) deletes everything this mode stored on the phone except the anonymous trial pass, which the app
keeps (on Android it is part of the phone's backup, as above). If the app holds
the key to an anonymous install record on the operator's server, it first asks
the server to delete that record and its trial budget (an Android phone restored
from this phone's backup shares that record, so its remaining trial goes too).
If the server can't be reached (you're offline, or the app needs an update), you
are told and can cancel. If you erase anyway, the install record stays on the
server. After a successful erase, the server still keeps:

- daily usage counts, with nothing left that links them to this phone
- anonymous feedback you sent that the operator hasn't collected yet, until it
  is collected
- an older install record from before a reinstall, if the phone still holds a
  pass for it, until the trial is switched on again and the phone is erased
  again

Apple's DeviceCheck flags, and Google's device recall if the operator switches
it on, are kept by Apple or Google and the operator can't clear them. They limit
how many free trials one phone can get after erasing.

## 5. Apple Health and Health Connect

If you switch them on, the app **reads** the listed measurements (blood
pressure, weight, heart rate, sleep, workouts with their calories and
distance, steps and blood oxygen) and stores them in your vault like a reading
you typed in. On Android the app also asks to read entries older than 30 days,
where Health Connect offers it; if you don't allow it, the app reads only the
last 30 days.

The app **writes** to Apple Health or Health Connect only if you also switch on
**Also write my entries** (off by default, in the iPhone and Android apps
only). It then copies the blood pressure entries (with the pulse you noted),
weight entries, and the workouts you complete in the app (start, end and type
only, no exercises, sets or weights) that you add or change on that phone to
the phone's Health store,
including entries recorded there by voice, through an AI app or from Telegram,
and, if you choose "Copy past entries", your past entries.
Syncing an entry from another device does not by itself copy it, and readings
imported from Health are never written back. These copies are outside your
vault and no longer protected by its encryption: Apple Health or Health
Connect, and every app you allowed to read blood pressure, heart rate, weight or
workouts there, handle them under their own security and
privacy settings. While the switch is on and write access is allowed, changes
you make on that phone update or remove the copies. If access is unavailable,
changes may wait and are retried when access returns and you reopen the app.
Turning the switch off stops future copying and updates, and leaves the copies
already there. To delete
them, remove Med Tracker's data in the Health app or in Health Connect. That
does not necessarily delete copies that other apps or backups already hold.

Health data is never used for advertising or sold, and leaves your vault
through the features in section 3 and this switch.
Imported measurements are part of your records, so the AI provider, ElevenLabs,
Telegram and an AI assistant you connect can receive them when you use those
features.
You can withdraw access at any time in the Health app or Health Connect.

## 6. Reminders

Reminders are composed on your device. With an account, a browser gets
reminders through our relay: it stores the fire time and an encrypted
payload, and for Telegram reminders the readable text until it is sent or
you unlink Telegram (section 3c), and the browser vendor's push service carries only the
encrypted payload. The phone apps schedule reminders on the phone itself; what Apple or Google
deliver to them is a content-free wake-up. Without an account, reminders are
scheduled on the phone itself. You choose
what a reminder shows on the lock screen: only "Medication time", or
**Detailed**, which adds the medication name, visible to anyone holding the
phone. The app asks when you turn reminders on; you can change it in Settings.

## 7. Where your data is, and who processes it

Our server runs on rented infrastructure in the European Union (Finland). The
categories of service providers that handle data on our behalf are:

| Provider category | What reaches them | When |
|---|---|---|
| Hosting | Our database: your encrypted records and the data in section 2, including the few items we can read | Always |
| Backup storage | A copy of our database: your encrypted records and the data in section 2, including the few items we can read, expiring within 30 days | Where backups are enabled |
| Push services (Apple, Google, browser vendors) | Browsers: reminder times and an opaque encrypted payload. Phone apps: a content-free wake-up only. Android app: Google also issues it an installation id with the push token, kept by Google and not sent to us | When you enable reminders |
| Email relay | The email address and our approval or decline notice | When we decide an emailed invite request |
| Mailbox (Purelymail) | Emails you send to our contact address and our replies: your email address and what you write | When you write to us by email |
| AI providers (ours on the free trial, or the one you chose) | The content of that feature's request: descriptions, photos, food names, exercise and plan names; for the assistant, the conversation, its notes on how you phrase things and every record it looks up, imported ones included | Section 3a, 3b |
| Voice provider (ElevenLabs) | Audio, transcript and every record the assistant looks up, also the parts it doesn't say aloud, imported ones included | Section 3b |
| Telegram | Reminder and message text; invite requests and bot feedback shown in the developer's chat | Sections 3c, 3h |
| Food database, RxNav | Search terms, drug names | Section 3e |

No provider in this table has the key to your vault. What a feature sends them,
they can read, as listed above.

The Android app shows its pages with Android System WebView, a part of the
phone made by Google. The app switches WebView's usage statistics off; if you
turned on usage and diagnostics on your phone, WebView may still send crash
reports to Google under that setting.

## 8. Your rights, and deleting your data

- **Access and portability:** **Settings → Backup & import → Save a backup**
  (without an account: **Settings → Sync & backup → Save a backup**) gives you
  every record in a documented file format, at any time, with no request to
  us.
- **Correction:** edit or delete any record in the app; the change syncs to
  all your devices.
- **Deleting your account:** **Settings → Account & privacy → Delete account**
  removes your account and all its data from our live database at once, in
  one transaction, and wipes this device's copy. Backups, where
  they run, expire within 30 days; in the rare case we restore an older
  backup, a deleted account could reappear until we delete it again.
  Deleted data is normally overwritten in our live database. For a while an
  earlier copy can remain in the database's own change file. In rare cases, and
  for data deleted before January 2027, a copy can stay in the database itself;
  we cannot say for how long. Invite-request rows and the
  developer's Telegram copy follow section 2 and 3h. Data already sent to a
  third party through a feature you used stays under that party's policy.
- **If you can't sign in:** when someone asks us to delete an account they
  can't sign in to, we delete it 180 days after the request, unless someone
  signs in to it in that time. After a technical fault we may have to start
  that wait again, and then it takes longer. Opening the app on a device that
  is already signed in does not count as signing in. We store the date of the
  request on the account until the account is deleted or the request is
  cancelled. We delete the request itself once we have answered it; the mailbox
  provider may keep its own copy for a time. If the account has a linked Telegram bot, we
  send a warning to that chat; it stays in the chat under Telegram's policy.
- **After deletion:** the keys were only ever yours, so we cannot read your
  records in a backup. The few items we can read (section 2) stay in it until it
  expires. Another device you still have unlocked keeps its own
  copy until you erase it there. Export first.
- Residents of the EU/EEA, the UK and similar jurisdictions have the rights
  described in their law (access, rectification, erasure, restriction,
  portability, objection). The app exercises most of them directly; for
  anything else, contact us (above). Our basis for processing the metadata in
  section 2 is providing the service you asked for; for the optional features
  in section 3, your consent, which you can withdraw in Settings.

## 9. Security

Accounts are protected by passkeys (no passwords to leak). Your vault key is
generated at random on your device and wrapped with a key derived from your
passkey; the server holds only encrypted envelopes it cannot open. Transport is TLS. If an incident ever
exposes our database or a provider's slice, we will notify affected account
holders and say plainly what class of data was involved — ciphertext,
metadata, the few items we can read (section 2), or a specific provider's slice — and what it can and cannot reveal.

## 10. Children

{{NAME}} is not directed at children under 13, and we do not knowingly
create accounts for them.

## 11. Changes

- 2026-10-25: rewritten by data category; product name, contact address, metadata and retention tables, provider categories and your rights added.
- 2026-12-03: section 5 names a workout's calories and distance and the Android read of entries older than 30 days; the Android push installation id (sections 2 and 7) and WebView crash reports (section 7) added.
- 2026-12-04: section 2 states when a phone's push token is deleted.
- 2026-12-21: section 3e: a drug name sent to RxNav is now used only to normalise the name.
- 2026-12-22: section 3e: accounts that finish first run having never held a medication, or take their records from the app used without an account, now start on checking medicine names on the phone (EU register) and send none to RxNav unless US register is picked or a backup that means US register is restored; the switch between the registers, when a check runs and what is kept from it are described. Section 2: feedback wording.
- 2026-12-22: section 8: what happens when someone asks us to delete an account they can't sign in to; section 2: the date of such a request.
- 2026-12-22: the names of Settings pages and buttons corrected to match the app, with and without an account; section 2 says what "Attach the app log" sends.
- 2026-12-24: sections 3, 5 and 7 say more exactly what AI, voice, Telegram and connected assistants receive: food, exercise and plan names, workout-sheet photos, every record the assistant looks up, and imported Apple Health or Health Connect data; who the free trial's AI provider is; what our ElevenLabs account keeps of a trial call. Sections 2, 3c, 7 and 8: which few items our server can read, how long the text of a coming Telegram reminder is stored, and what can remain of deleted data. The short version and sections 4, 5, 7 and 9 say where the optional features are an exception.
- 2026-12-24: section 4: on Android, a damaged file with your records can stay on the phone; what deletes it.
- 2026-12-24: section 2 says what the server log keeps about a voice call and about Telegram; sections 2, 3c and 6 say more exactly how long the text of a coming Telegram reminder is stored.
- 2026-12-24: section 2 lists the encrypted messages from your Telegram bot that wait on our server for your app.
- 2026-12-24: section 2 says what else our server keeps about such a message while the assistant works on it.
- 2026-12-24: section 7 names the company that hosts the mailbox of our contact address.
- 2026-12-24: section 2: resetting local sync no longer deletes the messages waiting for your app; messages a device can't open can be deleted in the app.
- 2026-12-25: "Two ways to use the app": the reminders that need an account are those sent through our server; without one the phone sets them itself (section 6).
- 2026-12-26: Section 2 explains why we keep a separate copy of a Telegram reminder's scheduled time after cancellation and when we remove it.

Changes to this policy are published at this address: we update the
effective date at the top and summarise material changes here. A feature that
creates a new category of data leaving your device asks for your consent in
the app before it runs, as the optional features in section 3 do today (the
drug lookup in 3e predates this rule: accounts that had it keep it until they
pick EU register, and restoring a backup with no register stored brings it
back).
