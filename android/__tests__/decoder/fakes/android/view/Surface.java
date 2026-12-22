package android.view;

import java.util.function.LongConsumer;

public class Surface {
  /** Receives the presentation times (µs) of the frames rendered to the surface. */
  public LongConsumer consumer = timeUs -> {};
}
