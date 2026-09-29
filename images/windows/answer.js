import { randomInt } from 'node:crypto';
import { systemOf, versionNumber } from '../../config/systems.js';

export const APPS_HOST = 'apps';
export const APPS_IP = '10.0.2.100';
export const APPS_URL = 'ftp://apps/windows/';

const desktopName = () => `DESKTOP-${Array.from({ length: 7 }, () => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'[randomInt(36)]).join('')}`;

export function windowsFacts(os) {
  const s = systemOf(os);
  if (s?.family !== 'windows' || versionNumber(s.version) < 6) throw new Error(`no answer file for ${os}: only Windows Vista and later install by themselves`);
  const v = versionNumber(s.version);
  if (!s.install?.image) throw new Error(`${os}: its system.json says no edition to install (install.image)`);
  return {
    arch: s.arch === 'x86_64' ? 'amd64' : 'x86',
    image: s.install.image,
    computer: v >= 10 ? desktopName() : 'User-PC',
    timeZone: v >= 6.01 ? 'UTC' : 'Greenwich Standard Time',
    modern: v >= 6.02,
    bypass: v >= 11,
  };
}

export const USER = 'User';
export const HELPER = 'C:\\vmhelper\\vmhelper.exe';
const HELPER_DIR = HELPER.replace(/\\[^\\]*$/, '');
export const REPORT_PORT = 'COM2';
export const HELPER_TASK = 'vmhelper';
export const MODE = [1024, 768];

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function autounattend(os) {
  const o = windowsFacts(os);
  const comp = (name, body) => `    <component name="${name}" processorArchitecture="${o.arch}" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS">\n${body}\n    </component>`;
  const locale = (winpe) => [
    winpe ? '      <SetupUILanguage><UILanguage>en-US</UILanguage></SetupUILanguage>' : null,
    '      <InputLocale>en-US</InputLocale>', '      <SystemLocale>en-US</SystemLocale>',
    '      <UILanguage>en-US</UILanguage>', '      <UserLocale>en-US</UserLocale>',
  ].filter(Boolean).join('\n');
  const findAndRun = (script) => `cmd /c "for %d in (D E F G H I J K L M N O P Q R S T) do @if exist %d:\\vmstream\\${script} call %d:\\vmstream\\${script}"`;
  const password = '<Password><Value></Value><PlainText>true</PlainText></Password>';

  const windowsPE = [
    comp('Microsoft-Windows-International-Core-WinPE', locale(true)),
    comp('Microsoft-Windows-Setup', `      <DiskConfiguration>
        <WillShowUI>OnError</WillShowUI>
        <Disk wcm:action="add">
          <DiskID>0</DiskID>
          <WillWipeDisk>true</WillWipeDisk>
          <CreatePartitions>
            <CreatePartition wcm:action="add"><Order>1</Order><Type>Primary</Type><Extend>true</Extend></CreatePartition>
          </CreatePartitions>
          <ModifyPartitions>
            <ModifyPartition wcm:action="add"><Order>1</Order><PartitionID>1</PartitionID><Format>NTFS</Format><Label>Windows</Label><Letter>C</Letter><Active>true</Active></ModifyPartition>
          </ModifyPartitions>
        </Disk>
      </DiskConfiguration>
      <ImageInstall>
        <OSImage>
          <InstallFrom><MetaData wcm:action="add"><Key>/IMAGE/NAME</Key><Value>${esc(o.image)}</Value></MetaData></InstallFrom>
          <InstallTo><DiskID>0</DiskID><PartitionID>1</PartitionID></InstallTo>
          <WillShowUI>OnError</WillShowUI>
        </OSImage>
      </ImageInstall>
${o.bypass ? `      <RunSynchronous>
${['BypassTPMCheck', 'BypassSecureBootCheck', 'BypassRAMCheck'].map((v, i) => `        <RunSynchronousCommand wcm:action="add"><Order>${i + 1}</Order><Path>reg add HKLM\\SYSTEM\\Setup\\LabConfig /v ${v} /t REG_DWORD /d 1 /f</Path></RunSynchronousCommand>`).join('\n')}
      </RunSynchronous>
` : ''}      <UserData>
        <AcceptEula>true</AcceptEula>
        <FullName>${USER}</FullName>
        <Organization></Organization>
        <ProductKey><Key></Key><WillShowUI>${o.modern ? 'Never' : 'OnError'}</WillShowUI></ProductKey>
      </UserData>`),
  ];

  const specialize = [
    comp('Microsoft-Windows-Shell-Setup', `      <ComputerName>${o.computer}</ComputerName>
      <RegisteredOwner>${USER}</RegisteredOwner>
      <RegisteredOrganization></RegisteredOrganization>
      <TimeZone>${o.timeZone}</TimeZone>`),
    comp('Microsoft-Windows-Deployment', `      <RunSynchronous>
        <RunSynchronousCommand wcm:action="add"><Order>1</Order><Description>vmstream machine settings</Description><Path>${esc(findAndRun('specialize.cmd'))}</Path></RunSynchronousCommand>
      </RunSynchronous>`),
  ];

  const oobe = o.modern
    ? `      <OOBE>
        <HideEULAPage>true</HideEULAPage>
        <HideLocalAccountScreen>true</HideLocalAccountScreen>
        <HideOEMRegistrationScreen>true</HideOEMRegistrationScreen>
        <HideOnlineAccountScreens>true</HideOnlineAccountScreens>
        <HideWirelessSetupInOOBE>true</HideWirelessSetupInOOBE>
        <ProtectYourPC>3</ProtectYourPC>
        <SkipMachineOOBE>true</SkipMachineOOBE>
        <SkipUserOOBE>true</SkipUserOOBE>
      </OOBE>`
    : `      <OOBE>
        <HideEULAPage>true</HideEULAPage>
        <NetworkLocation>Home</NetworkLocation>
        <ProtectYourPC>3</ProtectYourPC>
        <SkipMachineOOBE>true</SkipMachineOOBE>
        <SkipUserOOBE>true</SkipUserOOBE>
      </OOBE>
      <Display>
        <ColorDepth>32</ColorDepth>
        <HorizontalResolution>${MODE[0]}</HorizontalResolution>
        <VerticalResolution>${MODE[1]}</VerticalResolution>
        <RefreshRate>60</RefreshRate>
      </Display>`;
  const oobeSystem = [
    comp('Microsoft-Windows-International-Core', locale(false)),
    comp('Microsoft-Windows-Shell-Setup', `${oobe}
      <UserAccounts>
        <LocalAccounts>
          <LocalAccount wcm:action="add"><Name>${USER}</Name><DisplayName>${USER}</DisplayName><Group>Administrators</Group>${password}</LocalAccount>
        </LocalAccounts>
      </UserAccounts>
      <AutoLogon><Enabled>true</Enabled><Username>${USER}</Username>${password}<LogonCount>999</LogonCount></AutoLogon>
      <FirstLogonCommands>
        <SynchronousCommand wcm:action="add"><Order>1</Order><Description>vmstream first logon</Description><CommandLine>${esc(findAndRun('firstlogon.cmd'))}</CommandLine></SynchronousCommand>
      </FirstLogonCommands>
      <TimeZone>${o.timeZone}</TimeZone>`),
  ];

  const pass = (name, comps) => `  <settings pass="${name}">\n${comps.join('\n')}\n  </settings>`;
  return `<?xml version="1.0" encoding="utf-8"?>
<!-- Generated by images/windows/answer.js for ${os}. -->
<unattend xmlns="urn:schemas-microsoft-com:unattend" xmlns:wcm="http://schemas.microsoft.com/WMIConfig/2002/State" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
${pass('windowsPE', windowsPE)}
${pass('specialize', specialize)}
${pass('oobeSystem', oobeSystem)}
</unattend>
`;
}

const regAdd = (key, name, type, data) => `reg add "${key}" ${name === null ? '/ve' : `/v "${name}"`} /t ${type} /d "${data}" /f`;
const dword = (key, name, v) => regAdd(key, name, 'REG_DWORD', v);
const sz = (key, name, v) => regAdd(key, name, 'REG_SZ', v);
const regDel = (key, name) => `reg delete "${key}" /v "${name}" /f`;

export function userSettings(os, root) {
  const o = windowsFacts(os);
  const k = (p) => `${root}\\${p}`;
  const lines = [
    sz(k('Software\\Microsoft\\FTP'), 'Use PASV', 'yes'),
    sz(k('Software\\Microsoft\\FTP'), 'Use Web Based FTP', 'no'),
    dword(k('Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'), 'ReceiveTimeout', 3600000),
    dword(k('Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'), 'ProxyEnable', 1),
    sz(k('Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'), 'ProxyServer', `http=${APPS_IP}:3128;https=${APPS_IP}:3128`),
    sz(k('Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'), 'ProxyOverride', 'apps;<local>'),
    sz(k('Control Panel\\Desktop'), 'ScreenSaveActive', '0'),
    sz(k('Control Panel\\Desktop'), 'ScreenSaverIsSecure', '0'),
    regDel(k('Control Panel\\Desktop'), 'SCRNSAVE.EXE'),
    dword(k('Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\System'), 'DisableLockWorkstation', 1),
    sz(k('Control Panel\\Accessibility\\StickyKeys'), 'Flags', '506'),
    sz(k('Control Panel\\Accessibility\\Keyboard Response'), 'Flags', '122'),
    sz(k('Control Panel\\Accessibility\\ToggleKeys'), 'Flags', '58'),
    dword(k('Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Advanced'), 'EnableBalloonTips', 0),
    dword(k('Control Panel\\Desktop'), 'LogPixels', 96),
  ];
  if (o.modern) {
    const cdm = k('Software\\Microsoft\\Windows\\CurrentVersion\\ContentDeliveryManager');
    lines.push(
      regDel(k('Software\\Microsoft\\Windows\\CurrentVersion\\Run'), 'OneDriveSetup'),
      ...['SilentInstalledAppsEnabled', 'SystemPaneSuggestionsEnabled', 'SoftLandingEnabled', 'SubscribedContentEnabled',
        'SubscribedContent-310093Enabled', 'SubscribedContent-338388Enabled', 'SubscribedContent-338389Enabled',
        'SubscribedContent-353694Enabled', 'SubscribedContent-353696Enabled', 'SubscribedContent-338393Enabled',
        'SubscribedContent-353698Enabled', 'RotatingLockScreenEnabled', 'ContentDeliveryAllowed',
        'OemPreInstalledAppsEnabled', 'PreInstalledAppsEnabled'].map((n) => dword(cdm, n, 0)),
      dword(k('Software\\Microsoft\\Windows\\CurrentVersion\\UserProfileEngagement'), 'ScoobeSystemSettingEnabled', 0),
      dword(k('Control Panel\\Desktop'), 'Win8DpiScaling', 0),
      dword(k('Software\\Microsoft\\Windows\\CurrentVersion\\PushNotifications'), 'ToastEnabled', 0),
      dword(k('Software\\Policies\\Microsoft\\Windows\\Explorer'), 'DisableNotificationCenter', 1),
      dword(k('Software\\Microsoft\\Windows\\CurrentVersion\\Notifications\\Settings\\Windows.SystemToast.SecurityAndMaintenance'), 'Enabled', 0),
      dword(k('Software\\Microsoft\\Windows\\CurrentVersion\\Search'), 'SearchboxTaskbarMode', 1),
      dword(k('Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Advanced'), 'ShowCortanaButton', 0),
      dword(k('Software\\Microsoft\\Windows\\CurrentVersion\\Feeds'), 'ShellFeedsTaskbarViewMode', 2),
      dword(k('Software\\Policies\\Microsoft\\Windows\\CurrentVersion\\PushNotifications'), 'NoToastApplicationNotification', 1),
    );
  } else {
    lines.push(
      regDel(k('Software\\Microsoft\\Windows\\CurrentVersion\\Run'), 'WindowsWelcomeCenter'),
      regDel(k('Software\\Microsoft\\Windows\\CurrentVersion\\Run'), 'Sidebar'),
      dword(k('Software\\Microsoft\\Windows\\CurrentVersion\\Applets\\SysTray'), 'Services', 0x1d),
      dword(k('Software\\Microsoft\\Internet Explorer\\Main'), 'RunOnceHasShown', 1),
      dword(k('Software\\Microsoft\\Internet Explorer\\Main'), 'RunOnceComplete', 1),
    );
  }
  return lines;
}

const POWER = 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Power\\User\\PowerSchemes';
const POWER_TIMEOUTS = {
  sleep: '238c9fa8-0aad-41ed-83f4-97be242c8f20\\29f6c1db-86da-48c5-9fdb-f2b67b1f44da',
  hibernate: '238c9fa8-0aad-41ed-83f4-97be242c8f20\\9d7815a6-7ee4-497e-8888-515a05f02364',
  monitor: '7516b95f-f776-4464-8c53-06167f40cc99\\3c0bc021-c8a8-4e07-a973-6b14cbcb2b7e',
};

const UNIDENTIFIED = '010103000F0000F0010000000F0000F0C967A3643C3AD745950DA7859209176EF5B87C875FA20DF21951640E807D7C24';

export function machineSettings(os) {
  const o = windowsFacts(os);
  const pol = 'HKLM\\SOFTWARE\\Policies\\Microsoft';
  const lines = [
    `findstr /c:"${APPS_IP} ${APPS_HOST}" "%SystemRoot%\\System32\\drivers\\etc\\hosts" >nul || (echo.& echo ${APPS_IP} ${APPS_HOST})>> "%SystemRoot%\\System32\\drivers\\etc\\hosts"`,
    'reg add "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Network\\NewNetworkWindowOff" /f',
    dword(`${pol}\\Windows\\WindowsUpdate\\AU`, 'NoAutoUpdate', 1),
    dword(`${pol}\\Windows\\WindowsUpdate\\AU`, 'NoAutoRebootWithLoggedOnUsers', 1),
    dword(`${pol}\\Windows\\WindowsUpdate\\AU`, 'AUOptions', 1),
    'powercfg -h off',
    'powercfg -change -standby-timeout-ac 0',
    'powercfg -change -hibernate-timeout-ac 0',
    'powercfg -change -monitor-timeout-ac 0',
    'powercfg -change -disk-timeout-ac 0',
    'powercfg -setacvalueindex SCHEME_CURRENT SUB_BUTTONS PBUTTONACTION 3',
    'powercfg -setacvalueindex SCHEME_CURRENT SUB_NONE CONSOLELOCK 0',
    'powercfg -setactive SCHEME_CURRENT',
    'sc config SysMain start= disabled',
    'sc config WSearch start= disabled',
    'schtasks /Change /TN "\\Microsoft\\Windows\\Defrag\\ScheduledDefrag" /Disable',
    dword('HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Schedule\\Maintenance', 'MaintenanceDisabled', 1),
    dword(`${pol}\\SQMClient\\Windows`, 'CEIPEnable', 0),
    dword('HKLM\\SOFTWARE\\Microsoft\\Windows\\Windows Error Reporting', 'DontShowUI', 1),
    dword('HKLM\\SOFTWARE\\Microsoft\\Windows\\Windows Error Reporting', 'Disabled', 1),
    dword(`${pol}\\Windows\\Windows Error Reporting`, 'DontShowUI', 1),
    dword(`${pol}\\Windows\\Windows Error Reporting`, 'Disabled', 1),
    dword('HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer', 'NoClose', 1),
    'net accounts /maxpwage:unlimited',
    dword(`${pol}\\Windows\\DeviceInstall\\Settings`, 'SuppressNewHWUI', 1),
    dword(`${pol}\\Windows\\DeviceInstall\\Settings`, 'DisableBalloonTips', 1),
    dword(`${pol}\\Windows\\DriverSearching`, 'DontSearchWindowsUpdate', 1),
    dword(`${pol}\\Windows\\DriverSearching`, 'DontPromptForWindowsUpdate', 1),
    dword('HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\DriverSearching', 'SearchOrderConfig', 0),
    dword(`HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows NT\\CurrentVersion\\NetworkList\\Signatures\\${UNIDENTIFIED}`, 'Category', 1),
  ];
  if (o.modern) {
    lines.push(
      dword(`${pol}\\Windows\\DataCollection`, 'AllowTelemetry', 0),
      dword('HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\DataCollection', 'AllowTelemetry', 0),
      'sc config DiagTrack start= disabled',
      'sc config dmwappushservice start= disabled',
      dword(`${pol}\\Windows\\Windows Search`, 'AllowCortana', 0),
      dword(`${pol}\\Windows\\Windows Search`, 'DisableWebSearch', 1),
      dword(`${pol}\\Windows\\Windows Search`, 'ConnectedSearchUseWeb', 0),
      dword(`${pol}\\Windows\\Windows Search`, 'AllowSearchToUseLocation', 0),
      dword(`${pol}\\Windows\\Personalization`, 'NoLockScreen', 1),
      dword('HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System', 'EnableFirstLogonAnimation', 0),
      dword(`${pol}\\Windows\\OOBE`, 'DisablePrivacyExperience', 1),
      dword(`${pol}\\Windows\\CloudContent`, 'DisableWindowsConsumerFeatures', 1),
      dword(`${pol}\\Windows\\CloudContent`, 'DisableSoftLanding', 1),
      dword(`${pol}\\Windows\\Windows Feeds`, 'EnableFeeds', 0),
      dword(`${pol}\\WindowsStore`, 'AutoDownload', 2),
      dword(`${pol}\\Windows Defender Security Center\\Notifications`, 'DisableEnhancedNotifications', 1),
      dword(`${pol}\\Windows Defender Security Center\\Notifications`, 'DisableNotifications', 1),
      dword(`${pol}\\Windows Defender Security Center\\Systray`, 'HideSystray', 1),
      dword('HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer', 'HideSCAHealth', 1),
      dword('HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer', 'HideSCAMeetNow', 1),
      'schtasks /Change /TN "\\Microsoft\\Windows\\Windows Defender\\Windows Defender Scheduled Scan" /Disable',
      dword('HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Power', 'HiberbootEnabled', 0),
    );
  } else {
    const sc = ['HKLM\\SOFTWARE\\Microsoft\\Security Center', 'HKLM\\SOFTWARE\\Microsoft\\Security Center\\Svc'];
    const notify = ['AntiVirus', 'AntiSpyware', 'Firewall', 'AutoUpdate', 'Updates', 'InternetSettings', 'Uac'];
    const override = ['AntiVirus', 'AntiSpyware', 'Firewall'];
    lines.push(
      dword(`${pol}\\Windows Defender`, 'DisableAntiSpyware', 1),
      `del /f /q "%ProgramData%\\Microsoft\\Windows\\Start Menu\\Programs\\Windows Live.lnk"`,
      `rd /s /q "%ProgramData%\\Microsoft\\Windows\\Start Menu\\Programs\\Extras and Upgrades"`,
      `del /f /q "%ProgramData%\\Microsoft\\Windows\\Start Menu\\Programs\\Accessories\\Welcome Center.lnk"`,
      dword(sc[0], 'FirstRunDisabled', 1),
      ...sc.flatMap((key) => [
        ...override.map((n) => dword(key, `${n}Override`, 1)),
        ...notify.map((n) => dword(key, `${n}DisableNotify`, 1)),
      ]),
      dword(sc[1], 'EnableNotifications', 0),
    );
  }
  return lines;
}

const cmdFile = (lines) => `${lines.join('\r\n')}\r\n`;

export function answerFiles(os, { helper = null } = {}) {
  const o = windowsFacts(os);
  const log = '"%SystemRoot%\\Temp\\vmstream-setup.log"';
  const logged = (lines) => lines.map((l) => (l.includes('>>') ? l : `${l} >> ${log} 2>&1`));
  const specialize = [
    '@echo off',
    `echo ==== specialize %DATE% %TIME% >> ${log}`,
    ...logged(machineSettings(os)),
    ...(helper ? logged([
      `if not exist "${HELPER_DIR}" mkdir "${HELPER_DIR}"`,
      `icacls "${HELPER_DIR}" /inheritance:r /grant:r *S-1-5-18:(OI)(CI)F /grant:r *S-1-5-32-544:(OI)(CI)F /grant:r *S-1-5-32-545:(OI)(CI)RX`,
      `copy /y "%~dp0vmhelper.exe" "${HELPER}"`,
    ]) : []),
    ...(o.modern ? logged([`copy /y "%~dp0LayoutModification.xml" "%SystemDrive%\\Users\\Default\\AppData\\Local\\Microsoft\\Windows\\Shell\\LayoutModification.xml"`]) : []),
    `reg load HKU\\vmdefault "%SystemDrive%\\Users\\Default\\NTUSER.DAT" >> ${log} 2>&1`,
    ...logged(userSettings(os, 'HKU\\vmdefault')),
    `reg unload HKU\\vmdefault >> ${log} 2>&1`,
    `echo ==== specialize done >> ${log}`,
    'exit /b 0',
  ];
  const winlogon = 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon';
  const R = '"%TEMP%\\vmstream-report.txt"';
  const F = '"%TEMP%\\vmstream-ftp.txt"';
  const FO = '"%TEMP%\\vmstream-ftp-out.txt"';
  const say = (text) => `>> ${R} echo XREP ${text}`;
  const firstlogon = [
    '@echo off',
    'setlocal enableextensions',
    `echo ==== firstlogon %DATE% %TIME% as %USERNAME% >> ${log}`,
    ...logged(userSettings(os, 'HKCU')),
    `cscript //nologo "%~dp0shortcut.vbs" >> ${log} 2>&1`,
    ...(o.modern ? [`powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0res.ps1" >> ${log} 2>&1`] : []),
    ...(helper ? logged([`schtasks /Create /TN ${HELPER_TASK} /XML "%~dp0vmhelper-task.xml" /F`]) : []),
    ...logged([sz(winlogon, 'AutoAdminLogon', '1'), sz(winlogon, 'DefaultUserName', USER), sz(winlogon, 'DefaultPassword', ''),
      sz(winlogon, 'DefaultDomainName', '%COMPUTERNAME%'), regDel(winlogon, 'AutoLogonCount')]),
    ...logged([`wmic useraccount where "Name='${USER}'" set PasswordExpires=FALSE`]),
    `> ${R} echo XREP os=${os}`,
    `for /f "tokens=2 delims==" %%a in ('wmic path Win32_VideoController get CurrentHorizontalResolution /value ^| find "="') do for /f %%b in ("%%a") do set W=%%b`,
    `for /f "tokens=2 delims==" %%a in ('wmic path Win32_VideoController get CurrentVerticalResolution /value ^| find "="') do for /f %%b in ("%%a") do set H=%%b`,
    `for /f "tokens=2 delims==" %%a in ('wmic path Win32_VideoController get Name /value ^| find "="') do set GPU=%%a`,
    say('mode=%W%x%H%'),
    say('gpu=%GPU%'),
    `for /f "tokens=2 delims==" %%a in ('wmic os get Version /value ^| find "="') do for /f %%b in ("%%a") do set VER=%%b`,
    say('version=%VER%'),
    `for /f "tokens=2 delims==" %%a in ('wmic os get Caption /value ^| find "="') do set CAP=%%a`,
    say('caption=%CAP%'),
    `for /f "tokens=2 delims={}" %%a in ('wmic nicconfig where IPEnabled^=true get IPAddress /value ^| find "="') do ${say('ip=%%a')}`,
    `for /f "tokens=2 delims==" %%a in ('wmic nic where NetConnectionStatus^=2 get Name /value ^| find "="') do ${say('nic=%%a')}`,
    `for /f "tokens=2 delims==" %%a in ('wmic sounddev get Name /value ^| find "="') do ${say('sound=%%a')}`,
    `for /f "tokens=2 delims==" %%a in ('wmic path Win32_PointingDevice get Name /value ^| find "="') do ${say('pointer=%%a')}`,
    'set ADMIN=no',
    `net localgroup administrators | find /i "${USER}" >nul && set ADMIN=yes`,
    say('admin=%ADMIN%'),
    say('username=%USERNAME%'),
    say('profile=%USERPROFILE%'),
    say('computer=%COMPUTERNAME%'),
    `for /f "tokens=2 delims==" %%a in ('wmic computersystem get Workgroup /value ^| find "="') do for /f %%b in ("%%a") do ${say('workgroup=%%b')}`,
    `for /f "tokens=2,*" %%a in ('reg query "HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion" /v RegisteredOwner ^| find "RegisteredOwner"') do ${say('owner=%%b')}`,
    'set LUA=?',
    `for /f "tokens=3" %%a in ('reg query "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System" /v EnableLUA ^| find "EnableLUA"') do set LUA=%%a`,
    say('uac=%LUA%'),
    `for /f "tokens=2 delims==" %%a in ('wmic useraccount where "Name=\'${USER}\'" get PasswordExpires /value ^| find "="') do for /f %%b in ("%%a") do ${say('pwexpires=%%b')}`,
    `for /f "tokens=*" %%a in ('icacls "${HELPER_DIR}" ^| find ":"') do ${say('helperacl=%%a')}`,
    'set PASV=?',
    `for /f "tokens=4" %%a in ('reg query "HKCU\\Software\\Microsoft\\FTP" /v "Use PASV" ^| find "PASV"') do set PASV=%%a`,
    say('pasv=%PASV%'),
    'set RT=?',
    `for /f "tokens=3" %%a in ('reg query "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings" /v ReceiveTimeout ^| find "ReceiveTimeout"') do set RT=%%a`,
    say('receivetimeout=%RT%'),
    'set SS=?',
    `for /f "tokens=3" %%a in ('reg query "HKCU\\Control Panel\\Desktop" /v ScreenSaveActive ^| find "ScreenSaveActive"') do set SS=%%a`,
    say('screensaver=%SS%'),
    'set LNK=no',
    'if exist "%USERPROFILE%\\Desktop\\Apps.lnk" set LNK=yes',
    say('shortcut=%LNK%'),
    'set HOSTS=no',
    `findstr /c:"${APPS_HOST}" "%SystemRoot%\\System32\\drivers\\etc\\hosts" >nul && set HOSTS=yes`,
    say('hosts=%HOSTS%'),
    `for /f "tokens=3" %%a in ('reg query "${POWER}" /v ActivePowerScheme ^| find "ActivePowerScheme"') do set SCH=%%a`,
    ...Object.entries(POWER_TIMEOUTS).flatMap(([name, path]) => [
      `set ${name.toUpperCase()}=?`,
      `for /f "tokens=3" %%a in ('reg query "${POWER}\\%SCH%\\${path}" /v ACSettingIndex ^| find "ACSettingIndex"') do set ${name.toUpperCase()}=%%a`,
      say(`${name}=%${name.toUpperCase()}%`),
    ]),
    'set HELPER=no',
    `if exist "${HELPER}" set HELPER=yes`,
    say('helper=%HELPER%'),
    'set HSAME=no',
    `fc /b "%~dp0vmhelper.exe" "${HELPER}" >nul 2>&1 && set HSAME=yes`,
    say('helpersame=%HSAME%'),
    ...(o.modern ? [
      'set HSHA=?',
      `for /f "delims=" %%a in ('certutil -hashfile "${HELPER}" SHA256 ^| find /v ":"') do set HSHA=%%a`,
      'set HSHA=%HSHA: =%',
      say('helpersha=%HSHA%'),
    ] : []),
    'set AUTO=no',
    `schtasks /Query /TN ${HELPER_TASK} >nul 2>&1 && set AUTO=task`,
    say('autostart=%AUTO%'),
    `for /f "tokens=*" %%a in ('schtasks /Query /TN ${HELPER_TASK} /XML ^| findstr /c:"<RunLevel>" /c:"<LogonType>" /c:"<ExecutionTimeLimit>"') do ${say('helpertask=%%a')}`,
    ...(o.modern ? [
      'set DEF=?',
      `for /f "delims=" %%a in ('powershell -NoProfile -Command "try { $s = Get-MpComputerStatus -ErrorAction Stop; 'realtime=' + $s.RealTimeProtectionEnabled + ' threats=' + @(Get-MpThreatDetection -ErrorAction Stop).Count } catch { 'n/a' }"') do set DEF=%%a`,
      say('defender=%DEF%'),
    ] : []),
    ...(o.modern ? [] : [`for /f "tokens=*" %%a in ('reg query "HKLM\\SOFTWARE\\Microsoft\\Security Center" /s ^| find "REG_"') do ${say('securitycenter=%%a')}`]),
    'set SPEC=no',
    `findstr /c:"specialize done" ${log} >nul && set SPEC=yes`,
    say('specialize=%SPEC%'),
    `for /f "tokens=4" %%a in ('sc query audiosrv ^| find "STATE"') do ${say('audiosrv=%%a')}`,
    `for /f "tokens=3" %%a in ('reg query "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\MMDevices\\Audio\\Render" /s /v DeviceState ^| find "DeviceState"') do ${say('render=%%a')}`,
    'set DPI=?',
    `for /f "tokens=3" %%a in ('reg query "HKCU\\Control Panel\\Desktop\\WindowMetrics" /v AppliedDPI ^| find "AppliedDPI"') do set DPI=%%a`,
    say('dpi=%DPI%'),
    ...(o.modern ? [
      `for /f "delims=" %%a in ('powershell -NoProfile -Command "Get-NetConnectionProfile | Set-NetConnectionProfile -NetworkCategory Private; (Get-NetConnectionProfile | ForEach-Object { $_.InterfaceAlias + ':' + $_.NetworkCategory }) -join ', '"') do ${say('network=%%a')}`,
    ] : []),
    `for /f "tokens=*" %%a in ('cscript //nologo "%SystemRoot%\\System32\\slmgr.vbs" /dli ^| findstr /i /c:"status" /c:"remaining" /c:"reason"') do ${say('activation=%%a')}`,
    `for /f "tokens=*" %%a in ('cscript //nologo "%SystemRoot%\\System32\\slmgr.vbs" /xpr ^| findstr /v /r "^$"') do ${say('expiry=%%a')}`,
    `> ${F} echo open ${APPS_HOST} 21`,
    `>> ${F} echo user ${os}-${USER} report`,
    `>> ${F} echo quote XREP ftp=ok`,
    `>> ${F} echo quit`,
    `ftp -n -s:${F} > ${FO} 2>&1`,
    `type ${FO} >> ${log}`,
    'set APPS=no-greeting',
    `find "220 " ${FO} >nul && set APPS=ok`,
    say('appsport=%APPS%'),
    say('done'),
    `mode ${REPORT_PORT}: BAUD=115200 PARITY=N DATA=8 STOP=1 to=on xon=off odsr=off octs=off dtr=on rts=on idsr=off >> ${log} 2>&1`,
    `type ${R} > ${REPORT_PORT}`,
    `type ${R} >> ${log}`,
    `del ${R} ${F} ${FO}`,
    `echo ==== firstlogon done, shutting down >> ${log}`,
    'shutdown -s -t 5',
    'exit /b 0',
  ];
  const shortcut = [
    "' The desktop shortcut to the Apps drive, opened in Explorer. Chat opens it with !p Apps.",
    'Set sh = CreateObject("WScript.Shell")',
    'Set lnk = sh.CreateShortcut(sh.SpecialFolders("Desktop") & "\\Apps.lnk")',
    'lnk.TargetPath = sh.ExpandEnvironmentStrings("%SystemRoot%\\explorer.exe")',
    `lnk.Arguments = "${APPS_URL}"`,
    'lnk.IconLocation = sh.ExpandEnvironmentStrings("%SystemRoot%\\system32\\shell32.dll") & ",9"',
    'lnk.Description = "Apps"',
    'lnk.Save',
    'WScript.Echo "shortcut: " & lnk.FullName',
  ];
  const files = {
    'Autounattend.xml': autounattend(os),
    'vmstream/specialize.cmd': cmdFile(specialize),
    'vmstream/firstlogon.cmd': cmdFile(firstlogon),
    'vmstream/shortcut.vbs': cmdFile(shortcut),
  };
  if (o.modern) files['vmstream/res.ps1'] = cmdFile(resolutionPs1(MODE));
  if (o.modern) files['vmstream/LayoutModification.xml'] = TASKBAR_LAYOUT;
  if (helper) {
    files['vmstream/vmhelper.exe'] = helper;
    files['vmstream/vmhelper-task.xml'] = helperTask(USER);
  }
  return files;
}

export function helperTask(user) {
  const xml = `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>vmstream guest helper: answers the host on COM1</Description></RegistrationInfo>
  <Triggers>
    <LogonTrigger><Enabled>true</Enabled><UserId>${user}</UserId></LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${user}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>HighestAvailable</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>false</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings><StopOnIdleEnd>false</StopOnIdleEnd><RestartOnIdle>false</RestartOnIdle></IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>5</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec><Command>${HELPER}</Command></Exec>
  </Actions>
</Task>
`.replace(/\n/g, '\r\n');
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, 'utf16le')]);
}

const TASKBAR_LAYOUT = `<?xml version="1.0" encoding="utf-8"?>
<LayoutModificationTemplate xmlns="http://schemas.microsoft.com/Start/2014/LayoutModification"
    xmlns:defaultlayout="http://schemas.microsoft.com/Start/2014/FullDefaultLayout"
    xmlns:start="http://schemas.microsoft.com/Start/2014/StartLayout"
    xmlns:taskbar="http://schemas.microsoft.com/Start/2014/TaskbarLayout" Version="1">
  <LayoutOptions StartTileGroupCellWidth="6" />
  <DefaultLayoutOverride>
    <StartLayoutCollection>
      <defaultlayout:StartLayout GroupCellWidth="6" />
    </StartLayoutCollection>
  </DefaultLayoutOverride>
  <CustomTaskbarLayoutCollection PinListPlacement="Replace">
    <defaultlayout:TaskbarLayout>
      <taskbar:TaskbarPinList>
        <taskbar:DesktopApp DesktopApplicationLinkPath="%ALLUSERSPROFILE%\\Microsoft\\Windows\\Start Menu\\Programs\\Microsoft Edge.lnk" />
        <taskbar:DesktopApp DesktopApplicationLinkPath="%APPDATA%\\Microsoft\\Windows\\Start Menu\\Programs\\System Tools\\File Explorer.lnk" />
      </taskbar:TaskbarPinList>
    </defaultlayout:TaskbarLayout>
  </CustomTaskbarLayoutCollection>
</LayoutModificationTemplate>
`.replace(/\n/g, '\r\n');

function resolutionPs1([w, h]) {
  return [
    'Add-Type -TypeDefinition @"',
    'using System; using System.Runtime.InteropServices;',
    'public class VmRes {',
    '  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Ansi)]',
    '  public struct DEVMODE {',
    '    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmDeviceName;',
    '    public short dmSpecVersion, dmDriverVersion, dmSize, dmDriverExtra; public int dmFields;',
    '    public int dmPositionX, dmPositionY, dmDisplayOrientation, dmDisplayFixedOutput;',
    '    public short dmColor, dmDuplex, dmYResolution, dmTTOption, dmCollate;',
    '    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmFormName;',
    '    public short dmLogPixels; public int dmBitsPerPel, dmPelsWidth, dmPelsHeight, dmDisplayFlags, dmDisplayFrequency;',
    '    public int dmICMMethod, dmICMIntent, dmMediaType, dmDitherType, dmReserved1, dmReserved2, dmPanningWidth, dmPanningHeight;',
    '  }',
    '  [DllImport("user32.dll", CharSet = CharSet.Ansi)] public static extern bool EnumDisplaySettings(string dev, int mode, ref DEVMODE dm);',
    '  [DllImport("user32.dll", CharSet = CharSet.Ansi)] public static extern int ChangeDisplaySettings(ref DEVMODE dm, int flags);',
    '  public static int Set(int w, int h) {',
    '    DEVMODE dm = new DEVMODE(); dm.dmSize = (short)Marshal.SizeOf(typeof(DEVMODE));',
    '    EnumDisplaySettings(null, -1, ref dm);',
    '    dm.dmPelsWidth = w; dm.dmPelsHeight = h; dm.dmBitsPerPel = 32; dm.dmFields = 0x40000 | 0x80000 | 0x100000;',
    '    return ChangeDisplaySettings(ref dm, 1);',
    '  }',
    '}',
    '"@',
    `$r = [VmRes]::Set(${w}, ${h})`,
    `"resolution ${w}x${h}: ChangeDisplaySettings returned $r"`,
  ];
}
