import Link from '@docusaurus/Link';
import CodeBlock from '@theme/CodeBlock';
import Heading from '@theme/Heading';
import Layout from '@theme/Layout';
import type { ReactNode } from 'react';
import styles from './index.module.css';

const EXAMPLE = `const { currentFrame } = useVideoCompositionPlayer({
  composition,
  width, height,
  autoPlay: true,
  drawFrame: ({ canvas, currentTime, frames }) => {
    'worklet';
    // draw anything with the Skia canvas API —
    // video frames arrive as GPU textures
  },
});

return (
  <Canvas style={{ width, height }}>
    <Image image={currentFrame} width={width} height={height} />
  </Canvas>
);`;

const FEATURES: { title: string; body: string }[] = [
  {
    title: '🎞 GPU-fast decoding',
    body: 'Video frames go from the hardware decoder to Skia images on the GPU: converted in one pass, without a round trip through the CPU.',
  },
  {
    title: '🖌 Draw with Skia',
    body: 'Compose frames with the full React Native Skia imperative API inside a worklet: shaders, paragraphs, filters, anything.',
  },
  {
    title: '🪞 Preview = Export',
    body: 'The same drawFrame worklet renders the live preview and the exported file. What you see is exactly what you save.',
  },
  {
    title: '🎵 Audio mixing',
    body: 'Play video soundtracks and standalone audio items in sync during playback, mixed into an AAC track on export.',
  },
  {
    title: '⚡️ Hardware encoders',
    body: 'Export through MediaCodec on Android and AVAssetWriter on iOS, feeding the encoder GPU textures with zero readback.',
  },
  {
    title: '📱 Device-aware',
    body: 'Query Android decoding/encoding capabilities to pick a resolution, frame rate and bit rate the device actually supports.',
  },
];

export default function Home(): ReactNode {
  return (
    <Layout description="Video playback, compositing and encoding for React Native Skia">
      <header className={styles.hero}>
        <Heading as="h1" className={styles.heroTitle}>
          Video, meet <span>Skia</span>
        </Heading>
        <p className={styles.heroSubtitle}>
          Decode videos into GPU textures, compose them frame by frame with the
          React Native Skia canvas, and export the result through hardware
          encoders — audio included.
        </p>
        <div className={styles.buttons}>
          <Link
            className="button button--primary button--lg"
            to="/docs/getting-started"
          >
            Get Started
          </Link>
          <Link
            className={`button button--outline button--lg ${styles.heroGhostButton}`}
            href="https://github.com/AzzappApp/react-native-skia-video"
          >
            GitHub
          </Link>
        </div>
      </header>

      <main>
        <section className={styles.section}>
          <div className={styles.features}>
            {FEATURES.map((feature) => (
              <div key={feature.title} className={styles.feature}>
                <Heading as="h3">{feature.title}</Heading>
                <p>{feature.body}</p>
              </div>
            ))}
          </div>
        </section>

        <section className={styles.sectionAlt}>
          <div className={styles.codeExample}>
            <Heading as="h2" style={{ textAlign: 'center' }}>
              One worklet, every frame
            </Heading>
            <CodeBlock language="tsx">{EXAMPLE}</CodeBlock>
          </div>
        </section>

        <section className={styles.section}>
          <div className={styles.demo}>
            <img src="img/island-studio.gif" alt="Island Studio demo" />
            <div className={styles.demoText}>
              <Heading as="h2">Learn by example</Heading>
              <p>
                Seven complete tutorial apps are built on this library, among
                them <strong>Island Studio</strong> (a tiny video editor —
                montage, shader transitions, draggable overlays, soundtracks),
                <strong> Caption Studio</strong> (word-timed auto-captions) and
                <strong> Wave Studio</strong> (an audio-reactive music
                visualizer with no video items at all).
              </p>
              <div
                className={styles.buttons}
                style={{ justifyContent: 'flex-start' }}
              >
                <Link className="button button--primary" to="/docs/example">
                  Browse the examples
                </Link>
              </div>
            </div>
          </div>
        </section>
      </main>
    </Layout>
  );
}
