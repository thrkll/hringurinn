"""Offline DEM processing: crop, reproject, fill, build an LOD pyramid and write terrain tiles.

The output format is documented in docs/terrain-pipeline.md and consumed by src/terrain/.
"""

FORMAT_NAME = "hringurinn-terrain"
FORMAT_VERSION = 3
