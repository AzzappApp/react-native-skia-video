#!/usr/bin/env bash
# Runs the tests of the composition decoder that need no device nor Android SDK, only a JDK: the
# decoder of an item, and the frames extractor of the exports, are compiled against fakes of the
# Android classes they use (fakes/).
set -euo pipefail

cd "$(dirname "$0")"
sources=../../src/main/java/com/azzapp/rnskv
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT

javac -nowarn -d "$out" \
  $(find fakes com -name '*.java') \
  "$sources/ImageReaderFrameExtractor.java" \
  "$sources/TimeHelpers.java" \
  "$sources/VideoComposition.java" \
  "$sources/VideoCompositionDecoder.java" \
  "$sources/VideoCompositionFramesExtractorSync.java" \
  "$sources/VideoCompositionItemDecoder.java" \
  "$sources/VideoFrame.java"
java -cp "$out" com.azzapp.rnskv.VideoCompositionItemDecoderTest
java -cp "$out" com.azzapp.rnskv.VideoCompositionFramesExtractorSyncTest
