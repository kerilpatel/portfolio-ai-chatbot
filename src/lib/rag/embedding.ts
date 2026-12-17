/**
 * The embedding model and size, in one place: the fixture, the index
 * definition and the route's query embedding must all agree, or a query
 * vector is compared against chunk vectors from a different space.
 */
export const EMBEDDING_MODEL = "text-embedding-3-small";

/**
 * Fewer than the model's native 1536: measured at both, the separation
 * between on-topic and off-topic questions is no better at 1536, and 512
 * keeps the fixture and the free-tier index a third of the size.
 */
export const EMBEDDING_DIMENSIONS = 512;
