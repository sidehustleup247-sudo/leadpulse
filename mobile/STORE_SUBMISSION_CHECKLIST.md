# App Store & Google Play Submission Checklist (Gray-Labeled Neutral App)

## Why Gray-Label Avoids Apple Guideline 4.3 (Spam / Template App)
- Publish **ONE single neutral app** (`LeadConnect`, bundle ID `com.leadpulse.connector`) rather than cloning separate binaries per agency.
- All workspace logos, primary/accent colors, terminology (`Lead` / `Patient` / `Client`), and enabled tabs are loaded **dynamically after login** from `GET /api/mobile/branding` and cached locally for offline startup.

## Apple App Store Connect
- [ ] Apple Developer Program account active & App ID `com.leadpulse.connector` created with **Push Notifications** & **Associated Domains** capabilities.
- [ ] Upload **APNs Auth Key (.p8)** to Expo EAS (`eas credentials`) and store `APNS_AUTH_KEY` on LeadPulse backend.
- [ ] Complete **App Privacy Nutrition Labels**: Email, Name, Phone Number, Audio/Photos (user-attached MMS), Device ID (push tokens) — linked to user identity, NOT used for cross-app tracking.
- [ ] Confirm Info.plist permission strings (`NSFaceIDUsageDescription`, `NSCameraUsageDescription`, `NSPhotoLibraryUsageDescription`).
- [ ] Provide **demo reviewer credentials** in App Review Notes plus a note explaining multi-tenant agency workspace branding loaded dynamically post-login.
- [ ] Account deletion flow available inside Dashboard settings (Apple requirement).

## Google Play Console
- [ ] Create app in Play Console (`com.leadpulse.connector`), configure **Firebase Cloud Messaging (FCM)** `google-services.json`, store server key in `FCM_SERVER_KEY`.
- [ ] Complete **Data Safety** form (TLS in transit, encrypted token storage, user data deletion request flow).
- [ ] Verify target API level meets current Play policy (Expo SDK 52 defaults comply).
- [ ] Supply Content Rating questionnaire, Privacy Policy URL, Feature Graphic (`1024x500`), and Phone/Tablet screenshots.
- [ ] Build & submit via `eas build --platform all --profile production` and `eas submit --platform all --profile production`.
