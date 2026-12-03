cmake_minimum_required(VERSION 3.14)
project(runner LANGUAGES CXX)

# Define the application target. To change its name, change BINARY_NAME in the
# top-level CMakeLists.txt, not the value here, or `flutter run` will no longer
# work.
#
# Any new source files that you add to the application should be added here.
add_executable(${BINARY_NAME} WIN32
  "file_drop.cpp"
  "flutter_window.cpp"
  "main.cpp"
  "utils.cpp"
  "win32_window.cpp"
  "${FLUTTER_MANAGED_DIR}/generated_plugin_registrant.cc"
  "Runner.rc"
  "runner.exe.manifest"
)

# Apply the standard set of build settings. This can be removed for applications
# that need different build settings.
apply_standard_settings(${BINARY_NAME})

# The hotspot (hotspot.h) is made with the Windows Runtime's Wi-Fi Direct. Its
# headers want C++20 (with C++17 they reach for coroutines the compiler has
# since dropped), and what they'd be warned about isn't this project's to
# fix, so it's a library of its own with its own settings.
add_library(hotspot STATIC "hotspot.cpp")
apply_standard_settings(hotspot)
target_compile_features(hotspot PRIVATE cxx_std_20)
target_compile_options(hotspot PRIVATE /WX-)
target_compile_definitions(hotspot PRIVATE "NOMINMAX")
target_link_libraries(hotspot PUBLIC "WindowsApp.lib")

# Add preprocessor definitions for the build version.
target_compile_definitions(${BINARY_NAME} PRIVATE "FLUTTER_VERSION=\"${FLUTTER_VERSION}\"")
target_compile_definitions(${BINARY_NAME} PRIVATE "FLUTTER_VERSION_MAJOR=${FLUTTER_VERSION_MAJOR}")
target_compile_definitions(${BINARY_NAME} PRIVATE "FLUTTER_VERSION_MINOR=${FLUTTER_VERSION_MINOR}")
target_compile_definitions(${BINARY_NAME} PRIVATE "FLUTTER_VERSION_PATCH=${FLUTTER_VERSION_PATCH}")
target_compile_definitions(${BINARY_NAME} PRIVATE "FLUTTER_VERSION_BUILD=${FLUTTER_VERSION_BUILD}")

# Disable Windows macros that collide with C++ standard library functions.
target_compile_definitions(${BINARY_NAME} PRIVATE "NOMINMAX")

# Add dependency libraries and include directories. Add any application-specific
# dependencies here.
target_link_libraries(${BINARY_NAME} PRIVATE flutter flutter_wrapper_app)
target_link_libraries(${BINARY_NAME} PRIVATE "dwmapi.lib")
target_link_libraries(${BINARY_NAME} PRIVATE hotspot)
target_include_directories(${BINARY_NAME} PRIVATE "${CMAKE_SOURCE_DIR}")

# Run the Flutter tool portions of the build. This must not be removed.
add_dependencies(${BINARY_NAME} flutter_assemble)

# hotspot_check: makes a hotspot the way the app does and says how it went. On
# a computer with no Wi-Fi (the one that builds this, for one) it has to say
# so and end, which is what the App workflow runs it for. Built beside the
# app's own folder, so it isn't packed with it.
add_executable(hotspot_check "hotspot_check.cpp")
apply_standard_settings(hotspot_check)
target_compile_definitions(hotspot_check PRIVATE "NOMINMAX")
target_link_libraries(hotspot_check PRIVATE hotspot)
set_target_properties(hotspot_check PROPERTIES
  RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/checks"
)
