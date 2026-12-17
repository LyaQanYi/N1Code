#pragma once

#include <T3Highlights/HybridT3HighlightsSpec.hpp>

#include "SourceText.hpp"

namespace margelo::nitro::app::t3highlights {

class HybridT3Highlights : public HybridT3HighlightsSpec {
public:
  struct Class {
    using Base = HybridT3HighlightsSpec::Class;
    static constexpr const char* name = "T3Highlights";
    static const std::shared_ptr<const HybridClass>& get();
  };

  HybridT3Highlights() = default;

  std::optional<ArrayBuffer> tokenize(const std::string& source, double language) override;
  std::optional<ArrayBuffer> tokenizeSourceText(const SourceText& source, double language);

protected:
  const std::shared_ptr<const HybridClass>& getHybridClass() override {
    return Class::get();
  }
};

} // namespace margelo::nitro::app::t3highlights
