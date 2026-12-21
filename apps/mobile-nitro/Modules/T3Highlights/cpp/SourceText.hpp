#pragma once

#include <NitroModules/JSIConverter.hpp>
#include <string>

#include "Utf16ToUtf8.hpp"

namespace margelo::nitro::app::t3highlights {

/** A JS string as the UTF-8 bytes the lexer reads. */
struct SourceText {
  std::string utf8;
};

} // namespace margelo::nitro::app::t3highlights

namespace margelo::nitro {

// Hermes' own utf8() is several times slower than this for strings stored as
// UTF-16, which is any string containing at least one non-ASCII character.
template <>
struct JSIConverter<app::t3highlights::SourceText> final {
  static inline app::t3highlights::SourceText fromJSI(jsi::Runtime& runtime, const jsi::Value& arg) {
    app::t3highlights::SourceText source;
    jsi::String str = arg.asString(runtime);
    auto read = [&source](bool ascii, const void* data, size_t length) {
      if (ascii) {
        source.utf8.append(static_cast<const char*>(data), length);
      } else {
        app::t3highlights::appendUtf16AsUtf8(source.utf8, static_cast<const char16_t*>(data), length);
      }
    };
    if constexpr (requires { str.getStringData(runtime, read); }) {
      str.getStringData(runtime, read);
    } else {
      source.utf8 = str.utf8(runtime);
    }
    return source;
  }
  static inline jsi::Value toJSI(jsi::Runtime& runtime, const app::t3highlights::SourceText& arg) {
    return jsi::String::createFromUtf8(runtime, arg.utf8);
  }
  static inline bool canConvert(jsi::Runtime&, const jsi::Value& value) {
    return value.isString();
  }
};

} // namespace margelo::nitro
