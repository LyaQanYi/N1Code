// apps/mobile's modules/t3-highlights/cpp/HybridT3Highlights.cpp, on nitro-core's value ArrayBuffer.
#include "HybridT3Highlights.hpp"

#include <cstdint>
#include <mutex>
#include <string_view>

#include "t3_highlights.h"

namespace margelo::nitro::app::t3highlights {

namespace {
// The lexer's memory is process-global and every JS runtime shares it.
std::mutex lexerMutex;

std::optional<ArrayBuffer> tokenizeUtf8(std::string_view source, double language) {
  if (!(language >= 0 && language <= UINT8_MAX)) return std::nullopt;
  const auto languageId = static_cast<uint8_t>(language);
  if (languageId != language) return std::nullopt;

  std::lock_guard lock(lexerMutex);
  const uint32_t* records = nullptr;
  const int64_t count = t3_highlights_tokenize(reinterpret_cast<const uint8_t*>(source.data()),
                                               source.size(), languageId, &records);
  if (count < 0) return std::nullopt;
  const auto byteCount = static_cast<size_t>(count) * sizeof(uint32_t);
  if (records == nullptr || byteCount == 0) return ArrayBuffer::allocate(0);
  // The records live in the lexer's memory until its next run.
  return ArrayBuffer::copy(reinterpret_cast<const uint8_t*>(records), byteCount);
}
} // namespace

std::mutex& t3HighlightsLexerMutex() {
  return lexerMutex;
}

const std::shared_ptr<const HybridClass>& HybridT3Highlights::Class::get() {
  static const auto hybridClass = HybridClass::create<Class>([](HybridClass& clazz) {
    // Overrides HybridT3HighlightsSpec's std::string binding on the JS prototype so Hermes
    // strings decode via SourceText's ASCII-fast UTF-8 path instead of jsi::String::utf8().
    clazz.registerHybridMethod("tokenize", &HybridT3Highlights::tokenizeSourceText);
  });
  return hybridClass;
}

std::optional<ArrayBuffer> HybridT3Highlights::tokenize(const std::string& source, double language) {
  return tokenizeUtf8(source, language);
}

std::optional<ArrayBuffer> HybridT3Highlights::tokenizeSourceText(const SourceText& source,
                                                                  double language) {
  return tokenizeUtf8(source.utf8, language);
}

} // namespace margelo::nitro::app::t3highlights
