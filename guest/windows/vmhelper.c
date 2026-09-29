#define WIN32_LEAN_AND_MEAN
#define COBJMACROS
#include <windows.h>
#include <ole2.h>
#include <oleacc.h>

void *memset(void *d, int c, size_t n) { unsigned char *p = d; while (n--) *p++ = (unsigned char)c; return d; }
void *memcpy(void *d, const void *s, size_t n) { unsigned char *p = d; const unsigned char *q = s; while (n--) *p++ = *q++; return d; }

typedef HRESULT (WINAPI *AOFW)(HWND, DWORD, REFIID, void **);
typedef HRESULT (WINAPI *ACH)(IAccessible *, LONG, LONG, VARIANT *, LONG *);
static AOFW pAccessibleObjectFromWindow;
static ACH pAccessibleChildren;

static const GUID IID_IAcc = { 0x618736e0, 0x3c3d, 0x11cf, { 0x81, 0x0c, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71 } };

#define MAX_NODES 4000
#define MAX_MS 1500
#define MAX_DEPTH 20
#define LINE 256

static HANDLE com = INVALID_HANDLE_VALUE;
static char tag[16];

static int slen(const char *s) { int n = 0; while (s[n]) n++; return n; }
static char lower(char c) { return (c >= 'A' && c <= 'Z') ? (char)(c + 32) : c; }
static void put(char **o, char *end, const char *s) { while (*s && *o < end) *(*o)++ = *s++; }
static void putint(char **o, char *end, long v) {
  char b[12]; int n = 0; unsigned long u = v < 0 ? (unsigned long)(-v) : (unsigned long)v;
  if (v < 0 && *o < end) *(*o)++ = '-';
  do { b[n++] = (char)('0' + u % 10); u /= 10; } while (u && n < 11);
  while (n && *o < end) *(*o)++ = b[--n];
}

static int utf8name(BSTR w, char *out, int cap) {
  char tmp[LINE]; int n, i, j = 0;
  if (!w) return 0;
  n = WideCharToMultiByte(CP_UTF8, 0, w, -1, tmp, sizeof tmp, NULL, NULL);
  if (n <= 0) return 0;
  for (i = 0; tmp[i] && j < cap - 1; i++) {
    char c = tmp[i];
    if (c == '&') continue;
    if (c == '\r' || c == '\n' || c == '\t' || c == '|') c = ' ';
    if (c == ' ' && (j == 0 || out[j - 1] == ' ')) continue;
    out[j++] = c;
  }
  while (j && out[j - 1] == ' ') j--;
  out[j] = 0;
  return j;
}

static int same(const char *want, const char *have) {
  int a = slen(want), b = slen(have), i;
  while (b && (have[b - 1] == '.' || have[b - 1] == ':' || have[b - 1] == ' ')) b--;
  if (a != b) return 0;
  for (i = 0; i < a; i++) if (lower(want[i]) != lower(have[i])) return 0;
  return 1;
}
static int starts(const char *want, const char *have) {
  int a = slen(want), i;
  if (!a || slen(have) < a) return 0;
  for (i = 0; i < a; i++) if (lower(want[i]) != lower(have[i])) return 0;
  return 1;
}

static int clickable(long role) {
  switch (role) {
    case ROLE_SYSTEM_PUSHBUTTON: case ROLE_SYSTEM_MENUITEM: case ROLE_SYSTEM_LISTITEM: case ROLE_SYSTEM_PAGETAB:
    case ROLE_SYSTEM_CHECKBUTTON: case ROLE_SYSTEM_RADIOBUTTON: case ROLE_SYSTEM_LINK: case ROLE_SYSTEM_OUTLINEITEM:
    case ROLE_SYSTEM_BUTTONDROPDOWN: case ROLE_SYSTEM_SPLITBUTTON: case ROLE_SYSTEM_BUTTONMENU: case ROLE_SYSTEM_MENUBAR:
    case ROLE_SYSTEM_COMBOBOX: case ROLE_SYSTEM_BUTTONDROPDOWNGRID: case ROLE_SYSTEM_CELL: case ROLE_SYSTEM_TEXT:
      return 1;
  }
  return 0;
}

typedef struct { const char *want; int mode;
  int nodes; DWORD deadline, stop; int found; int prefix; long x, y, w, h, role; char name[LINE]; int listed; } Walk;
#define LATE(k) ((LONG)(GetTickCount() - (k)->stop) >= 0)
static void share(Walk *k, DWORD ms) { DWORD end = GetTickCount() + ms; k->stop = (LONG)(end - k->deadline) > 0 ? k->deadline : end; }

static void report(Walk *k, long x, long y, long w, long h, long role, const char *name);
#define DONE(k) ((k)->mode == 0 && (k)->found == 2 && clickable((k)->role))

static int visit(Walk *k, IAccessible *acc, VARIANT *id, int depth) {
  BSTR bn = NULL; VARIANT st, ro; long x = 0, y = 0, w = 0, h = 0; char name[LINE];
  if (++k->nodes > MAX_NODES) return 0;
  VariantInit(&st); VariantInit(&ro);
  if (FAILED(IAccessible_get_accState(acc, *id, &st)) || st.vt != VT_I4) return 1;
  if (st.lVal & STATE_SYSTEM_INVISIBLE) return 0;
  if (st.lVal & STATE_SYSTEM_OFFSCREEN) return 1;
  if (FAILED(IAccessible_accLocation(acc, &x, &y, &w, &h, *id)) || w <= 0 || h <= 0) return 1;
  IAccessible_get_accRole(acc, *id, &ro);
  if (SUCCEEDED(IAccessible_get_accName(acc, *id, &bn)) && bn) {
    if (utf8name(bn, name, sizeof name)) report(k, x, y, w, h, ro.vt == VT_I4 ? ro.lVal : 0, name);
    SysFreeString(bn);
  }
  (void)depth;
  return !(ro.vt == VT_I4 && ro.lVal == ROLE_SYSTEM_LISTITEM);
}

static void walk(Walk *k, IAccessible *acc, int depth) {
  VARIANT self, kids[64]; LONG count = 0, got = 0, i, start = 0;
  if (depth > MAX_DEPTH || k->nodes > MAX_NODES || DONE(k) || LATE(k)) return;
  VariantInit(&self); self.vt = VT_I4; self.lVal = CHILDID_SELF;
  if (!visit(k, acc, &self, depth)) return;
  if (FAILED(IAccessible_get_accChildCount(acc, &count)) || count <= 0) return;
  while (start < count && k->nodes <= MAX_NODES && !DONE(k) && !LATE(k)) {
    LONG want = count - start > 64 ? 64 : count - start;
    for (i = 0; i < want; i++) VariantInit(&kids[i]);
    if (FAILED(pAccessibleChildren(acc, start, want, kids, &got)) || got <= 0) break;
    for (i = 0; i < got; i++) {
      if (kids[i].vt == VT_DISPATCH && kids[i].pdispVal) {
        IAccessible *child = NULL;
        if (SUCCEEDED(IDispatch_QueryInterface(kids[i].pdispVal, &IID_IAcc, (void **)&child)) && child) {
          walk(k, child, depth + 1);
          IAccessible_Release(child);
        }
      } else if (kids[i].vt == VT_I4) {
        visit(k, acc, &kids[i], depth + 1);
      }
      VariantClear(&kids[i]);
    }
    start += got;
  }
}

typedef HRESULT (WINAPI *DGWA)(HWND, DWORD, PVOID, DWORD);
static DGWA pDwmGetWindowAttribute;
static int cloaked(HWND hwnd) {
  DWORD c = 0;
  return pDwmGetWindowAttribute && SUCCEEDED(pDwmGetWindowAttribute(hwnd, 14 , &c, sizeof c)) && c;
}

static void window(Walk *k, HWND hwnd) {
  IAccessible *acc = NULL;
  if (!hwnd || !IsWindowVisible(hwnd) || cloaked(hwnd) || LATE(k) || DONE(k)) return;
  k->nodes = 0;
  if (FAILED(pAccessibleObjectFromWindow(hwnd, (DWORD)OBJID_WINDOW, &IID_IAcc, (void **)&acc)) || !acc) return;
  walk(k, acc, 0);
  IAccessible_Release(acc);
}

static void sendline(const char *s) {
  DWORD n; char b[LINE + 18]; int t = slen(tag), l = slen(s);
  if (l > LINE) l = LINE;
  memcpy(b, tag, (unsigned)t); memcpy(b + t, s, (unsigned)l); b[t + l] = '\n';
  if (com != INVALID_HANDLE_VALUE) WriteFile(com, b, (DWORD)(t + l + 1), &n, NULL);
}

static void item(const char *tag, long x, long y, long w, long h, long role, const char *name) {
  char b[LINE + 64], *o = b, *end = b + sizeof b - 1;
  put(&o, end, tag); put(&o, end, " ");
  putint(&o, end, x); put(&o, end, " "); putint(&o, end, y); put(&o, end, " ");
  putint(&o, end, w); put(&o, end, " "); putint(&o, end, h); put(&o, end, " ");
  putint(&o, end, role); put(&o, end, "|"); put(&o, end, name);
  *o = 0; sendline(b);
}

static void report(Walk *k, long x, long y, long w, long h, long role, const char *name) {
  if (k->mode == 1) {
    if (clickable(role) && k->listed < 200) { item("ITEM", x, y, w, h, role, name); k->listed++; }
    return;
  }
  if (same(k->want, name) && (k->found < 2 || (!clickable(k->role) && clickable(role)))) {
    k->found = 2; k->x = x; k->y = y; k->w = w; k->h = h; k->role = role;
    memcpy(k->name, name, (unsigned)slen(name) + 1);
  } else if (!k->found && clickable(role) && starts(k->want, name)) {
    k->found = 1; k->x = x; k->y = y; k->w = w; k->h = h; k->role = role;
    memcpy(k->name, name, (unsigned)slen(name) + 1);
  }
}

typedef struct { Walk *k; HWND skip[3]; int n; } Enum;
static BOOL CALLBACK others(HWND hwnd, LPARAM lp) {
  Enum *e = (Enum *)lp;
  if (hwnd == e->skip[0] || hwnd == e->skip[1] || hwnd == e->skip[2]) return TRUE;
  if (!IsWindowVisible(hwnd) || GetWindow(hwnd, GW_OWNER) || ++e->n > 24) return e->n <= 24;
  window(e->k, hwnd);
  return !DONE(e->k) && !LATE(e->k);
}

static HWND desktopIcons(HWND *host) {
  HWND w = FindWindowA("Progman", NULL), view = w ? FindWindowExA(w, NULL, "SHELLDLL_DefView", NULL) : NULL, ww = NULL;
  while (!view && (ww = FindWindowExA(NULL, ww, "WorkerW", NULL)) != NULL)
    if ((view = FindWindowExA(ww, NULL, "SHELLDLL_DefView", NULL)) != NULL) w = ww;
  *host = view ? w : FindWindowA("Progman", NULL);
  return view ? FindWindowExA(view, NULL, "SysListView32", NULL) : NULL;
}

static BOOL CALLBACK defView(HWND hwnd, LPARAM lp) {
  char c[24];
  if (GetClassNameA(hwnd, c, sizeof c) && !lstrcmpA(c, "SHELLDLL_DefView") && IsWindowVisible(hwnd)) { *(HWND *)lp = hwnd; return FALSE; }
  return TRUE;
}
static void files(Walk *k, HWND top) {
  HWND view = NULL; IAccessible *acc = NULL;
  if (!top || DONE(k) || LATE(k)) return;
  EnumChildWindows(top, defView, (LPARAM)&view);
  if (!view) return;
  k->nodes = 0;
  if (SUCCEEDED(pAccessibleObjectFromWindow(view, (DWORD)OBJID_CLIENT, &IID_IAcc, (void **)&acc)) && acc) { walk(k, acc, 0); IAccessible_Release(acc); }
}

static void search(Walk *k) {
  HWND fg = GetForegroundWindow(), tray = FindWindowA("Shell_TrayWnd", NULL), prog;
  HWND icons = desktopIcons(&prog);
  Enum e;
  share(k, 450); files(k, fg);
  share(k, 450); window(k, fg);
  share(k, 150); window(k, tray);
  share(k, 50); window(k, FindWindowA("Button", "Start"));
  share(k, 150);
  if (icons && !DONE(k) && !LATE(k)) { IAccessible *acc = NULL;
    k->nodes = 0;
    if (SUCCEEDED(pAccessibleObjectFromWindow(icons, (DWORD)OBJID_CLIENT, &IID_IAcc, (void **)&acc)) && acc) { walk(k, acc, 0); IAccessible_Release(acc); } }
  if (DONE(k)) return;
  k->stop = k->deadline;
  e.k = k; e.skip[0] = fg; e.skip[1] = tray; e.skip[2] = prog; e.n = 0;
  EnumWindows(others, (LPARAM)&e);
}

typedef BOOL (WINAPI *OPT)(HANDLE, DWORD, PHANDLE);
typedef BOOL (WINAPI *LPV)(LPCSTR, LPCSTR, PLUID);
typedef BOOL (WINAPI *ATP)(HANDLE, BOOL, PTOKEN_PRIVILEGES, DWORD, PTOKEN_PRIVILEGES, PDWORD);
static void timePrivilege(void) {
  HMODULE adv = LoadLibraryA("advapi32.dll"); HANDLE tok; TOKEN_PRIVILEGES tp; OPT open; LPV look; ATP adj;
  if (!adv) return;
  open = (OPT)(void (*)(void))GetProcAddress(adv, "OpenProcessToken");
  look = (LPV)(void (*)(void))GetProcAddress(adv, "LookupPrivilegeValueA");
  adj = (ATP)(void (*)(void))GetProcAddress(adv, "AdjustTokenPrivileges");
  if (!open || !look || !adj || !open(GetCurrentProcess(), TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY, &tok)) return;
  tp.PrivilegeCount = 1; tp.Privileges[0].Attributes = SE_PRIVILEGE_ENABLED;
  if (look(NULL, "SeSystemtimePrivilege", &tp.Privileges[0].Luid)) adj(tok, FALSE, &tp, 0, NULL, NULL);
  CloseHandle(tok);
}

static void fromUnix(unsigned long t, SYSTEMTIME *st) {
  unsigned long days = t / 86400, sec = t % 86400, z = days + 719468, era = z / 146097, doe = z - era * 146097;
  unsigned long yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365, doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
  unsigned long mp = (5 * doy + 2) / 153, m = mp < 10 ? mp + 3 : mp - 9;
  memset(st, 0, sizeof *st);
  st->wYear = (WORD)(yoe + era * 400 + (m <= 2)); st->wMonth = (WORD)m; st->wDay = (WORD)(doy - (153 * mp + 2) / 5 + 1);
  st->wHour = (WORD)(sec / 3600); st->wMinute = (WORD)(sec / 60 % 60); st->wSecond = (WORD)(sec % 60);
}

static void setTime(const char *s) {
  unsigned long t = 0; SYSTEMTIME st; char b[24], *o = b;
  if (!*s) { sendline("ERR"); return; }
  for (; *s; s++) { if (*s < '0' || *s > '9' || t > 429496728UL) { sendline("ERR"); return; } t = t * 10 + (unsigned long)(*s - '0'); }
  if (t < 1577836800UL) { sendline("ERR"); return; }
  fromUnix(t, &st);
  if (SetSystemTime(&st)) { sendline("OK"); return; }
  put(&o, b + sizeof b - 1, "ERR "); putint(&o, b + sizeof b - 1, (long)GetLastError()); *o = 0; sendline(b);
}

static int noacc(void) { return !pAccessibleObjectFromWindow || !pAccessibleChildren; }
static void handle(char *line) {
  Walk k; int t = 0;
  memset(&k, 0, sizeof k);
  k.deadline = k.stop = GetTickCount() + MAX_MS;
  tag[0] = 0;
  if (line[0] == '#') {
    while (line[t] && line[t] != ' ' && t < 14) { tag[t] = line[t]; t++; }
    if (line[t] != ' ') { tag[0] = 0; sendline("ERR"); return; }
    tag[t] = ' '; tag[t + 1] = 0; line += t + 1;
  }
  if (starts("TIME ", line)) { setTime(line + 5); return; }
  if (same("PING", line)) { sendline(noacc() ? "PONG vmhelper 1 noacc" : "PONG vmhelper 1"); return; }
  if (noacc()) { sendline(same("LIST", line) ? "END" : "NONE"); return; }
  if (same("LIST", line)) { k.mode = 1; search(&k); sendline("END"); return; }
  if (starts("FIND ", line) && line[5]) {
    k.want = line + 5; k.mode = 0; search(&k);
    if (k.found) item("BOX", k.x, k.y, k.w, k.h, k.role, k.name); else sendline("NONE");
    return;
  }
  sendline("ERR");
}

static int opencom(void) {
  DCB dcb; COMMTIMEOUTS to;
  com = CreateFileA("COM1", GENERIC_READ | GENERIC_WRITE, 0, NULL, OPEN_EXISTING, 0, NULL);
  if (com == INVALID_HANDLE_VALUE) return 0;
  memset(&dcb, 0, sizeof dcb); dcb.DCBlength = sizeof dcb;
  GetCommState(com, &dcb);
  dcb.BaudRate = CBR_115200; dcb.ByteSize = 8; dcb.Parity = NOPARITY; dcb.StopBits = ONESTOPBIT;
  dcb.fBinary = TRUE; dcb.fOutxCtsFlow = FALSE; dcb.fOutxDsrFlow = FALSE; dcb.fDtrControl = DTR_CONTROL_ENABLE;
  dcb.fRtsControl = RTS_CONTROL_ENABLE; dcb.fOutX = FALSE; dcb.fInX = FALSE;
  SetCommState(com, &dcb);
  memset(&to, 0, sizeof to); to.ReadIntervalTimeout = 50; to.ReadTotalTimeoutConstant = 1000; to.WriteTotalTimeoutConstant = 1000;
  SetCommTimeouts(com, &to);
  return 1;
}

void entry(void) {
  HMODULE oleacc; char line[LINE]; int n = 0;
  if (CreateMutexA(NULL, TRUE, "vmstream-vmhelper") && GetLastError() == ERROR_ALREADY_EXISTS) ExitProcess(0);
  CoInitialize(NULL);
  oleacc = LoadLibraryA("oleacc.dll");
  pAccessibleObjectFromWindow = oleacc ? (AOFW)(void (*)(void))GetProcAddress(oleacc, "AccessibleObjectFromWindow") : NULL;
  pAccessibleChildren = oleacc ? (ACH)(void (*)(void))GetProcAddress(oleacc, "AccessibleChildren") : NULL;
  timePrivilege();
  { HMODULE dwm = LoadLibraryA("dwmapi.dll");
    pDwmGetWindowAttribute = dwm ? (DGWA)(void (*)(void))GetProcAddress(dwm, "DwmGetWindowAttribute") : NULL; }
  for (;;) {
    if (com == INVALID_HANDLE_VALUE && !opencom()) { Sleep(2000); continue; }
    for (;;) {
      char c; DWORD got = 0;
      if (!ReadFile(com, &c, 1, &got, NULL)) { CloseHandle(com); com = INVALID_HANDLE_VALUE; break; }
      if (!got) continue;
      if (c == '\r') continue;
      if (c == '\n') {
        line[n] = 0; n = 0;
        handle(line);
        continue;
      }
      if (n < LINE - 1) line[n++] = c;
    }
  }
}
