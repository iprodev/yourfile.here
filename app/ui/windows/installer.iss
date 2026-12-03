; The setup program for Windows (Inno Setup 6), made by tool/build-desktop.sh:
;
;   iscc /DAppVersion=0.12.2 /DVersionNumbers=0.12.2 /DArch=x64 /DPayload=<the app's folder> \
;        /DOutputDir=<where it goes> /DOutputName=<its name, without .exe> windows\installer.iss
;
; Arch is x64 or arm64. It installs for the person running it (no
; administrator needed), or for everyone if they choose so, into its own
; folder, with a Start menu entry, one in Explorer's Send to menu (files sent
; there are files to send, in the app) and, if asked, one on the desktop. A
; newer one installs over an older one (same AppId), and it closes the app
; first if it's open, in the background too. Uninstalling removes what it
; installed, the app's start when the person signs in (if it was set), and
; the firewall rules Windows made for the app.

#ifndef AppVersion
  #error AppVersion is needed: /DAppVersion=...
#endif
#ifndef VersionNumbers
  #define VersionNumbers AppVersion
#endif
#ifndef Arch
  #define Arch "x64"
#endif
#ifndef Payload
  #error Payload is needed: /DPayload=<the folder flutter build windows made>
#endif
#ifndef OutputDir
  #define OutputDir "."
#endif
#ifndef OutputName
  #define OutputName "yourfile.here-setup"
#endif

#define AppName "yourfile.here"
#define AppExe "yourfile.exe"

[Setup]
; Never change it: it's how a newer version finds the one it replaces.
AppId={{9F248814-94E1-4CCC-8A68-7E886B328005}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher={#AppName}
AppPublisherURL=https://yourfile.here
AppSupportURL=https://yourfile.here
AppUpdatesURL=https://github.com/iprodev/yourfile.here/releases
AppCopyright=(C) 2026 {#AppName}
VersionInfoVersion={#VersionNumbers}
VersionInfoProductName={#AppName}
VersionInfoDescription={#AppName} setup
DefaultDirName={autopf}\{#AppName}
DefaultGroupName={#AppName}
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
; Send to is the person's own, even in an install for everyone.
UsedUserAreasWarning=no
OutputDir={#OutputDir}
OutputBaseFilename={#OutputName}
SetupIconFile=runner\resources\app_icon.ico
UninstallDisplayIcon={app}\{#AppExe}
UninstallDisplayName={#AppName}
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
ShowLanguageDialog=auto
; The app is closed before its files are replaced, and started again after.
CloseApplications=yes
RestartApplications=no
MinVersion=10.0.17763
#if Arch == "arm64"
ArchitecturesAllowed=arm64
ArchitecturesInstallIn64BitMode=arm64
#else
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
#endif

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"
Name: "french"; MessagesFile: "compiler:Languages\French.isl"
Name: "german"; MessagesFile: "compiler:Languages\German.isl"
Name: "spanish"; MessagesFile: "compiler:Languages\Spanish.isl"
Name: "portuguese"; MessagesFile: "compiler:Languages\Portuguese.isl"
Name: "brazilianportuguese"; MessagesFile: "compiler:Languages\BrazilianPortuguese.isl"
Name: "turkish"; MessagesFile: "compiler:Languages\Turkish.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked

[Files]
Source: "{#Payload}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\{#AppName}"; Filename: "{app}\{#AppExe}"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\{#AppExe}"; Tasks: desktopicon
Name: "{usersendto}\{#AppName}"; Filename: "{app}\{#AppExe}"

[Registry]
; The app sets this itself when it's to start with Windows (This device);
; nothing is made here, it's only taken away with the app.
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: none; ValueName: "{#AppName}"; Flags: uninsdeletevalue dontcreatekey

[Run]
Filename: "{app}\{#AppExe}"; Description: "{cm:LaunchProgram,{#AppName}}"; Flags: nowait postinstall skipifsilent

[UninstallRun]
; Windows adds firewall rules for the app the first time it's let through;
; removing them needs an administrator, so only an install for everyone does.
Filename: "{sys}\netsh.exe"; Parameters: "advfirewall firewall delete rule name=all program=""{app}\{#AppExe}"""; Flags: runhidden waituntilterminated; Check: IsAdminInstallMode; RunOnceId: "FirewallRules"
