# The desktop's side of a tray icon, for a private session bus: the StatusNotifier watcher and host that draws the
# icon and presses its menu, and the notification server. Commands arrive as JSON lines on stdin, one answer line each.
# Electron offers no way to press its own tray menu on Linux, so this presses it over D-Bus as a desktop does.
import json
import sys
import threading
import gi
gi.require_version("Gio", "2.0")
from gi.repository import Gio, GLib

WATCHER = """<node><interface name="org.kde.StatusNotifierWatcher">
<method name="RegisterStatusNotifierItem"><arg type="s" direction="in"/></method>
<method name="RegisterStatusNotifierHost"><arg type="s" direction="in"/></method>
<property name="RegisteredStatusNotifierItems" type="as" access="read"/>
<property name="IsStatusNotifierHostRegistered" type="b" access="read"/>
<property name="ProtocolVersion" type="i" access="read"/>
<signal name="StatusNotifierItemRegistered"><arg type="s"/></signal>
<signal name="StatusNotifierHostRegistered"/>
</interface></node>"""
NOTIFICATIONS = """<node><interface name="org.freedesktop.Notifications">
<method name="Notify"><arg type="s" direction="in"/><arg type="u" direction="in"/><arg type="s" direction="in"/>
<arg type="s" direction="in"/><arg type="s" direction="in"/><arg type="as" direction="in"/><arg type="a{sv}" direction="in"/>
<arg type="i" direction="in"/><arg type="u" direction="out"/></method>
<method name="CloseNotification"><arg type="u" direction="in"/></method>
<method name="GetCapabilities"><arg type="as" direction="out"/></method>
<method name="GetServerInformation"><arg type="s" direction="out"/><arg type="s" direction="out"/><arg type="s" direction="out"/><arg type="s" direction="out"/></method>
<signal name="ActionInvoked"><arg type="u"/><arg type="s"/></signal>
<signal name="NotificationClosed"><arg type="u"/><arg type="u"/></signal>
</interface></node>"""
ITEM = "org.kde.StatusNotifierItem"
MENU = "com.canonical.dbusmenu"

bus = Gio.bus_get_sync(Gio.BusType.SESSION)
items = {}
notices = []


def watched(_bus, sender, _path, _interface, method, args, invocation):
    if method == "RegisterStatusNotifierItem":
        named = args.unpack()[0]
        items[sender] = named if named.startswith("/") else "/StatusNotifierItem"
        Gio.bus_watch_name_on_connection(bus, sender, Gio.BusNameWatcherFlags.NONE, None, lambda _b, gone: items.pop(gone, None))
    invocation.return_value(None)


def shown(_bus, _sender, _path, _interface, name):
    if name == "RegisteredStatusNotifierItems":
        return GLib.Variant("as", list(items))
    return GLib.Variant("b", True) if name == "IsStatusNotifierHostRegistered" else GLib.Variant("i", 0)


def notified(_bus, _sender, _path, _interface, method, args, invocation):
    if method == "Notify":
        _app, _replaces, _icon, title, body, *_rest = args.unpack()
        notices.append({"title": title, "body": body})
        invocation.return_value(GLib.Variant("(u)", (len(notices),)))
    elif method == "CloseNotification":
        notice_id = args.unpack()[0]
        bus.emit_signal(None, "/org/freedesktop/Notifications", "org.freedesktop.Notifications", "NotificationClosed", GLib.Variant("(uu)", (notice_id, 3)))
        invocation.return_value(None)
    elif method == "GetCapabilities":
        invocation.return_value(GLib.Variant("(as)", (["body", "actions"],)))
    elif method == "GetServerInformation":
        invocation.return_value(GLib.Variant("(ssss)", ("stand-in", "packdeck", "1", "1.2")))
    else:
        invocation.return_value(None)


# Without a deadline of its own, since an app on a computer short of memory can take longer to answer than any deadline
# set here; the test's time limit ends a call no app answers.
def call(owner, path, interface, method, args):
    return bus.call_sync(owner, path, interface, method, args, None, Gio.DBusCallFlags.NONE, GLib.MAXINT, None).unpack()


def menu():
    owner, item = next(iter(items.items()))
    path = call(owner, item, "org.freedesktop.DBus.Properties", "Get", GLib.Variant("(ss)", (ITEM, "Menu")))[0]
    _revision, (_id, _properties, children) = call(owner, path, MENU, "GetLayout", GLib.Variant("(iias)", (0, -1, [])))
    rows = []

    def walk(entries):
        for number, properties, below in entries:
            if properties.get("type") != "separator":
                # A doubled underscore is dbusmenu's escape for one the label shows.
                label = properties.get("label", "").replace("__", "_")
                rows.append({"id": number, "label": label, "on": properties.get("toggle-state") == 1, "enabled": properties.get("enabled", True)})
            walk(below)
    walk(children)
    return owner, path, rows


def answer(command):
    if command["do"] == "items":
        return len(items)
    if command["do"] == "notices":
        return notices
    if command["do"] == "clickNotice":
        notice_id = int(command.get("id", len(notices)))
        bus.emit_signal(None, "/org/freedesktop/Notifications", "org.freedesktop.Notifications", "ActionInvoked", GLib.Variant("(us)", (notice_id, "default")))
        bus.flush_sync(None)
        return True
    if command["do"] == "tooltip":
        owner, item = next(iter(items.items()))
        tip = call(owner, item, "org.freedesktop.DBus.Properties", "Get", GLib.Variant("(ss)", (ITEM, "ToolTip")))[0]
        return tip[2] if isinstance(tip, (list, tuple)) and len(tip) >= 3 else str(tip)
    if command["do"] == "activate":
        owner, item = next(iter(items.items()))
        call(owner, item, ITEM, "Activate", GLib.Variant("(ii)", (0, 0)))
        return True
    owner, path, rows = menu()
    if command["do"] == "press":
        row = next(row for row in rows if row["label"] == command["label"] and row["enabled"])
        # Sent without waiting for a reply, which an app that quits on the press never gives.
        event = GLib.Variant("(isvu)", (row["id"], "clicked", GLib.Variant("s", ""), 0))
        bus.call(owner, path, MENU, "Event", event, None, Gio.DBusCallFlags.NONE, 5000, None, None)
        bus.flush_sync(None)
        return True
    return rows


def respond(line):
    try:
        said = {"value": answer(json.loads(line))}
    except Exception as error:
        said = {"error": f"{type(error).__name__}: {error}"}
    print(json.dumps(said), flush=True)


# On a thread of its own: the app's notification call blocks its main process until this bus client answers, so a menu
# read on the main loop would wait for the app while the app waits for it.
def listen():
    for line in sys.stdin:
        respond(line)
    GLib.idle_add(loop.quit)


for xml, path, called, read in ((WATCHER, "/StatusNotifierWatcher", watched, shown), (NOTIFICATIONS, "/org/freedesktop/Notifications", notified, None)):
    bus.register_object(path, Gio.DBusNodeInfo.new_for_xml(xml).interfaces[0], called, read, None)
for name in ("org.kde.StatusNotifierWatcher", "org.freedesktop.Notifications"):
    call("org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "RequestName", GLib.Variant("(su)", (name, 4)))
loop = GLib.MainLoop()
threading.Thread(target=listen, daemon=True).start()
print(json.dumps({"value": "ready"}), flush=True)
loop.run()
