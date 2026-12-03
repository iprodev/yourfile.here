#include "my_application.h"

#include <flutter_linux/flutter_linux.h>

#include <cstring>

#include "flutter/generated_plugin_registrant.h"

// The app, and what the interface asks of Linux through the
// "app.yourfile.here/device" channel (lib/src/device.dart):
// - opening / incoming: files to send that the app is handed: on the command
//   line, by a second copy of it (one copy runs at a time where there's a
//   session bus), or dragged onto the window.
// - background: closing the window only hides it; the app goes on, to
//   receive, and opening it again shows the window.
// - onTop: the window stays above the others.
// - attention: something arrived; the window shows, marked as wanting it.
// - show, quit.
struct _MyApplication {
  GtkApplication parent_instance;
  char** dart_entrypoint_arguments;
  GtkWindow* window;
  FlMethodChannel* channel;
  // Whether the interface has asked for what the app was handed (after which
  // what comes is passed on as it comes), and what it hasn't had yet.
  gboolean listening;
  GPtrArray* pending;
  gboolean background;
  // Started with the computer (its autostart entry): hidden until it's opened.
  gboolean hidden;
};

G_DEFINE_TYPE(MyApplication, my_application, GTK_TYPE_APPLICATION)

namespace {

// The paths, as the interface takes them: {"paths": [...]}.
FlValue* paths_value(GPtrArray* paths) {
  FlValue* list = fl_value_new_list();
  for (guint i = 0; i < paths->len; i++) {
    fl_value_append_take(
        list, fl_value_new_string(static_cast<const gchar*>(paths->pdata[i])));
  }
  FlValue* map = fl_value_new_map();
  fl_value_set_string_take(map, "paths", list);
  return map;
}

gboolean flag(FlValue* arguments, const char* name) {
  if (arguments == nullptr ||
      fl_value_get_type(arguments) != FL_VALUE_TYPE_MAP) {
    return FALSE;
  }
  FlValue* value = fl_value_lookup_string(arguments, name);
  return value != nullptr && fl_value_get_type(value) == FL_VALUE_TYPE_BOOL &&
         fl_value_get_bool(value);
}

// Files to send, for the interface: kept until it asks (opening).
void hand_in(MyApplication* self, GPtrArray* paths) {
  if (paths->len == 0) {
    return;
  }
  if (!self->listening || self->channel == nullptr) {
    for (guint i = 0; i < paths->len; i++) {
      g_ptr_array_add(self->pending,
                      g_strdup(static_cast<const gchar*>(paths->pdata[i])));
    }
    return;
  }
  g_autoptr(FlValue) arguments = paths_value(paths);
  fl_method_channel_invoke_method(self->channel, "incoming", arguments,
                                  nullptr, nullptr, nullptr);
}

void reveal(MyApplication* self) {
  self->hidden = FALSE;
  if (self->window == nullptr) {
    return;
  }
  gtk_widget_show(GTK_WIDGET(self->window));
  gtk_window_present(self->window);
}

// Shown, and marked as wanting the person, without taking the focus.
void attention(MyApplication* self) {
  self->hidden = FALSE;
  if (self->window == nullptr) {
    return;
  }
  if (!gtk_widget_get_visible(GTK_WIDGET(self->window))) {
    gtk_widget_show(GTK_WIDGET(self->window));
  }
  if (!gtk_window_is_active(self->window)) {
    gtk_window_set_urgency_hint(self->window, TRUE);
  }
}

gboolean quit_cb(gpointer user_data) {
  g_application_quit(G_APPLICATION(user_data));
  return G_SOURCE_REMOVE;
}

void method_call_cb(FlMethodChannel* channel, FlMethodCall* method_call,
                    gpointer user_data) {
  MyApplication* self = MY_APPLICATION(user_data);
  const gchar* method = fl_method_call_get_name(method_call);
  FlValue* arguments = fl_method_call_get_args(method_call);
  g_autoptr(FlMethodResponse) response = nullptr;
  if (strcmp(method, "opening") == 0) {
    self->listening = TRUE;
    g_autoptr(FlValue) handed = paths_value(self->pending);
    g_ptr_array_set_size(self->pending, 0);
    response = FL_METHOD_RESPONSE(fl_method_success_response_new(handed));
  } else if (strcmp(method, "background") == 0) {
    self->background = flag(arguments, "on");
    // Started hidden with nothing left to open it again from: it shows.
    if (!self->background && self->hidden) {
      reveal(self);
    }
    response = FL_METHOD_RESPONSE(fl_method_success_response_new(nullptr));
  } else if (strcmp(method, "onTop") == 0) {
    if (self->window != nullptr) {
      gtk_window_set_keep_above(self->window, flag(arguments, "on"));
    }
    response = FL_METHOD_RESPONSE(fl_method_success_response_new(nullptr));
  } else if (strcmp(method, "attention") == 0) {
    attention(self);
    response = FL_METHOD_RESPONSE(fl_method_success_response_new(nullptr));
  } else if (strcmp(method, "show") == 0) {
    reveal(self);
    response = FL_METHOD_RESPONSE(fl_method_success_response_new(nullptr));
  } else if (strcmp(method, "quit") == 0) {
    response = FL_METHOD_RESPONSE(fl_method_success_response_new(nullptr));
    g_idle_add(quit_cb, self);
  } else {
    response = FL_METHOD_RESPONSE(fl_method_not_implemented_response_new());
  }
  g_autoptr(GError) error = nullptr;
  if (!fl_method_call_respond(method_call, response, &error)) {
    g_warning("Failed to answer %s: %s", method, error->message);
  }
}

// Closing the window: in the background it's only hidden.
gboolean delete_event_cb(GtkWidget* widget, GdkEvent* event,
                         gpointer user_data) {
  MyApplication* self = MY_APPLICATION(user_data);
  if (!self->background) {
    return FALSE;
  }
  gtk_widget_hide(widget);
  return TRUE;
}

gboolean focus_in_cb(GtkWidget* widget, GdkEvent* event, gpointer user_data) {
  gtk_window_set_urgency_hint(GTK_WINDOW(widget), FALSE);
  return FALSE;
}

// Files dragged onto the window are files to send.
void drag_data_received_cb(GtkWidget* widget, GdkDragContext* context, gint x,
                           gint y, GtkSelectionData* data, guint info,
                           guint time, gpointer user_data) {
  MyApplication* self = MY_APPLICATION(user_data);
  g_autoptr(GPtrArray) paths = g_ptr_array_new_with_free_func(g_free);
  g_auto(GStrv) uris = gtk_selection_data_get_uris(data);
  for (gchar** uri = uris; uri != nullptr && *uri != nullptr; uri++) {
    gchar* path = g_filename_from_uri(*uri, nullptr, nullptr);
    if (path != nullptr) {
      g_ptr_array_add(paths, path);
    }
  }
  hand_in(self, paths);
}

}  // namespace

// Called when first Flutter frame received.
static void first_frame_cb(MyApplication* self, FlView* view) {
  // Started with the computer: it stays in the background until opened.
  if (!self->hidden) {
    gtk_widget_show(gtk_widget_get_toplevel(GTK_WIDGET(view)));
  }
}

// Implements GApplication::activate: the window, made the first time, and
// brought up when the app is opened again.
static void my_application_activate(GApplication* application) {
  MyApplication* self = MY_APPLICATION(application);
  if (self->window != nullptr) {
    reveal(self);
    return;
  }

  GtkWindow* window =
      GTK_WINDOW(gtk_application_window_new(GTK_APPLICATION(application)));
  self->window = window;
  gtk_window_set_default_size(window, 480, 860);
  gtk_window_set_title(window, "yourfile.here");

  // The window's icon is beside the program, in its data folder.
  g_autofree gchar* program = g_file_read_link("/proc/self/exe", nullptr);
  if (program != nullptr) {
    g_autofree gchar* folder = g_path_get_dirname(program);
    g_autofree gchar* icon = g_build_filename(folder, "data", "icon.png", nullptr);
    gtk_window_set_icon_from_file(window, icon, nullptr);
  }

  g_autoptr(FlDartProject) project = fl_dart_project_new();
  fl_dart_project_set_dart_entrypoint_arguments(
      project, self->dart_entrypoint_arguments);

  FlView* view = fl_view_new(project);
  GdkRGBA background_color;
  // Background defaults to black, override it here if necessary, e.g. #00000000
  // for transparent.
  gdk_rgba_parse(&background_color, "#000000");
  fl_view_set_background_color(view, &background_color);
  gtk_widget_show(GTK_WIDGET(view));
  gtk_container_add(GTK_CONTAINER(window), GTK_WIDGET(view));

  g_signal_connect(window, "delete-event", G_CALLBACK(delete_event_cb), self);
  g_signal_connect(window, "focus-in-event", G_CALLBACK(focus_in_cb), self);

  static const GtkTargetEntry kDropTargets[] = {
      {const_cast<gchar*>("text/uri-list"), 0, 0},
  };
  gtk_drag_dest_set(GTK_WIDGET(view), GTK_DEST_DEFAULT_ALL, kDropTargets, 1,
                    GDK_ACTION_COPY);
  g_signal_connect(view, "drag-data-received",
                   G_CALLBACK(drag_data_received_cb), self);

  // Show the window when Flutter renders.
  // Requires the view to be realized so we can start rendering.
  g_signal_connect_swapped(view, "first-frame", G_CALLBACK(first_frame_cb),
                           self);
  gtk_widget_realize(GTK_WIDGET(view));

  fl_register_plugins(FL_PLUGIN_REGISTRY(view));

  g_autoptr(FlStandardMethodCodec) codec = fl_standard_method_codec_new();
  self->channel = fl_method_channel_new(
      fl_engine_get_binary_messenger(fl_view_get_engine(view)),
      "app.yourfile.here/device", FL_METHOD_CODEC(codec));
  fl_method_channel_set_method_call_handler(self->channel, method_call_cb,
                                            self, nullptr);

  gtk_widget_grab_focus(GTK_WIDGET(view));
}

// Implements GApplication::open: a second copy of the app was started with
// files (from a file manager's Open with, say): they're files to send.
static void my_application_open(GApplication* application, GFile** files,
                                gint n_files, const gchar* hint) {
  MyApplication* self = MY_APPLICATION(application);
  if (self->window == nullptr) {
    g_application_activate(application);
  }
  g_autoptr(GPtrArray) paths = g_ptr_array_new_with_free_func(g_free);
  for (gint i = 0; i < n_files; i++) {
    gchar* path = g_file_get_path(files[i]);
    if (path != nullptr) {
      g_ptr_array_add(paths, path);
    }
  }
  reveal(self);
  hand_in(self, paths);
}

// Implements GApplication::local_command_line.
static gboolean my_application_local_command_line(GApplication* application,
                                                  gchar*** arguments,
                                                  int* exit_status) {
  MyApplication* self = MY_APPLICATION(application);
  // Strip out the first argument as it is the binary name.
  self->dart_entrypoint_arguments = g_strdupv(*arguments + 1);
  self->hidden = g_strv_contains(
      const_cast<const gchar* const*>(self->dart_entrypoint_arguments),
      "--hidden");

  g_autoptr(GError) error = nullptr;
  if (!g_application_register(application, nullptr, &error)) {
    g_warning("Failed to register: %s", error->message);
    *exit_status = 1;
    return TRUE;
  }
  *exit_status = 0;

  // Another copy is already running: it opens its window, and takes the
  // files as files to send. Started with the computer, nothing changes.
  if (g_application_get_is_remote(application)) {
    g_autoptr(GPtrArray) files = g_ptr_array_new_with_free_func(g_object_unref);
    for (gchar** argument = self->dart_entrypoint_arguments;
         *argument != nullptr; argument++) {
      if ((*argument)[0] == '-') {
        continue;
      }
      g_ptr_array_add(files, g_file_new_for_commandline_arg(*argument));
    }
    if (files->len > 0) {
      g_application_open(application,
                         reinterpret_cast<GFile**>(files->pdata),
                         static_cast<gint>(files->len), "");
    } else if (!self->hidden) {
      g_application_activate(application);
    }
    return TRUE;
  }

  g_application_activate(application);
  return TRUE;
}

// Implements GApplication::startup.
static void my_application_startup(GApplication* application) {
  // MyApplication* self = MY_APPLICATION(object);

  // Perform any actions required at application startup.

  G_APPLICATION_CLASS(my_application_parent_class)->startup(application);
}

// Implements GApplication::shutdown.
static void my_application_shutdown(GApplication* application) {
  // MyApplication* self = MY_APPLICATION(object);

  // Perform any actions required at application shutdown.

  G_APPLICATION_CLASS(my_application_parent_class)->shutdown(application);
}

// Implements GObject::dispose.
static void my_application_dispose(GObject* object) {
  MyApplication* self = MY_APPLICATION(object);
  g_clear_pointer(&self->dart_entrypoint_arguments, g_strfreev);
  g_clear_object(&self->channel);
  g_clear_pointer(&self->pending, g_ptr_array_unref);
  G_OBJECT_CLASS(my_application_parent_class)->dispose(object);
}

static void my_application_class_init(MyApplicationClass* klass) {
  G_APPLICATION_CLASS(klass)->activate = my_application_activate;
  G_APPLICATION_CLASS(klass)->open = my_application_open;
  G_APPLICATION_CLASS(klass)->local_command_line =
      my_application_local_command_line;
  G_APPLICATION_CLASS(klass)->startup = my_application_startup;
  G_APPLICATION_CLASS(klass)->shutdown = my_application_shutdown;
  G_OBJECT_CLASS(klass)->dispose = my_application_dispose;
}

static void my_application_init(MyApplication* self) {
  self->pending = g_ptr_array_new_with_free_func(g_free);
}

MyApplication* my_application_new() {
  // Set the program name to the application ID, which helps various systems
  // like GTK and desktop environments map this running application to its
  // corresponding .desktop file. This ensures better integration by allowing
  // the application to be recognized beyond its binary name.
  g_set_prgname(APPLICATION_ID);

  // One copy runs at a time (where there's a session bus to find it by): a
  // second hands its files to the first (local_command_line).
  return MY_APPLICATION(g_object_new(my_application_get_type(),
                                     "application-id", APPLICATION_ID, "flags",
                                     G_APPLICATION_HANDLES_OPEN, nullptr));
}
