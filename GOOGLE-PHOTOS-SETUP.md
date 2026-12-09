# Google Photos connection

The writing toolbar uses the existing Supabase Google provider with the additional
`https://www.googleapis.com/auth/photospicker.mediaitems.readonly` scope. Ordinary
Google login keeps its current scopes. No extra client secret is stored in the website.

## Google Cloud setup

In the same Google Cloud project as the Google OAuth client configured in Supabase:

1. Enable **Google Photos Picker API** (`photospicker.googleapis.com`). This is different from Google Picker API.
2. In Google Auth Platform → Data Access, add the picker scope above.
3. If the OAuth app is in testing, add the intended Google account as a test user.
4. Keep the existing Supabase Google callback configuration.

Official configuration: https://developers.google.com/photos/overview/configure-your-app
Picker flow: https://developers.google.com/photos/picker/guides/get-started-picker

## Use

Sign in to monote, open a chapter, click Google 포토, and approve the additional
permission with the same account. After returning, click Google 포토에서 선택.
Choose photos and finish; monote downloads the selected images, compresses them,
and saves them using the same chapter photo workflow as local uploads.

The selection is limited to the photos chosen by the user. Videos are skipped.
No Google photo access token is copied to the manuscript or extra persistent storage.
Selection sessions are deleted after the operation. An expired provider token requires
reconnecting; Supabase does not automatically refresh Google provider access tokens.

## Verification limits

Tests mock OAuth, picker sessions, download, account mismatch and disabled API errors.
Live account authorization, Google Cloud configuration and browser download CORS
must be verified with the user's Google project and iPad. If the photo host blocks
browser downloads, a trusted authenticated backend is required; never route access
tokens or private photo URLs through a public third-party CORS proxy.
