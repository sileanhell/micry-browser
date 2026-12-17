"""GPU presets SunBrowser reports through WebGL/WebGPU. Kept identical to javascript/src/webgl-presets.json."""

import json

WEBGL_PRESETS = json.loads(
    r"""
{
  "windows": {
    "params": {
      "MAX_TEXTURE_SIZE": 16384,
      "MAX_CUBE_MAP_TEXTURE_SIZE": 16384,
      "MAX_RENDERBUFFER_SIZE": 16384,
      "MAX_VIEWPORT_DIMS": [
        32767,
        32767
      ]
    },
    "gpus": [
      {
        "vendor": "Google Inc. (Intel)",
        "renderer": "ANGLE (Intel, Intel(R) UHD Graphics 620 (0x00005917) Direct3D11 vs_5_0 ps_5_0, D3D11)",
        "adapter": {
          "vendor": "intel",
          "architecture": "gen-9"
        }
      },
      {
        "vendor": "Google Inc. (Intel)",
        "renderer": "ANGLE (Intel, Intel(R) UHD Graphics 630 (0x00003E92) Direct3D11 vs_5_0 ps_5_0, D3D11)",
        "adapter": {
          "vendor": "intel",
          "architecture": "gen-9"
        }
      },
      {
        "vendor": "Google Inc. (Intel)",
        "renderer": "ANGLE (Intel, Intel(R) Iris(R) Xe Graphics (0x00009A49) Direct3D11 vs_5_0 ps_5_0, D3D11)",
        "adapter": {
          "vendor": "intel",
          "architecture": "gen-12lp"
        }
      },
      {
        "vendor": "Google Inc. (NVIDIA)",
        "renderer": "ANGLE (NVIDIA, NVIDIA GeForce GTX 1650 (0x00001F82) Direct3D11 vs_5_0 ps_5_0, D3D11)",
        "adapter": {
          "vendor": "nvidia",
          "architecture": "turing"
        }
      },
      {
        "vendor": "Google Inc. (NVIDIA)",
        "renderer": "ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 (0x00002504) Direct3D11 vs_5_0 ps_5_0, D3D11)",
        "adapter": {
          "vendor": "nvidia",
          "architecture": "ampere"
        }
      },
      {
        "vendor": "Google Inc. (AMD)",
        "renderer": "ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001638) Direct3D11 vs_5_0 ps_5_0, D3D11)",
        "adapter": {
          "vendor": "amd",
          "architecture": "gcn-5"
        }
      }
    ]
  },
  "macos-x64": {
    "params": {
      "MAX_TEXTURE_SIZE": 16384,
      "MAX_CUBE_MAP_TEXTURE_SIZE": 16384,
      "MAX_RENDERBUFFER_SIZE": 16384,
      "MAX_VIEWPORT_DIMS": [
        16384,
        16384
      ]
    },
    "gpus": [
      {
        "vendor": "Google Inc. (Intel)",
        "renderer": "ANGLE (Intel, ANGLE Metal Renderer: Intel(R) Iris(TM) Plus Graphics 655, Unspecified Version)"
      },
      {
        "vendor": "Google Inc. (Intel)",
        "renderer": "ANGLE (Intel, ANGLE Metal Renderer: Intel(R) UHD Graphics 630, Unspecified Version)"
      }
    ]
  },
  "macos-arm64": {
    "params": {
      "MAX_TEXTURE_SIZE": 16384,
      "MAX_CUBE_MAP_TEXTURE_SIZE": 16384,
      "MAX_RENDERBUFFER_SIZE": 16384,
      "MAX_VIEWPORT_DIMS": [
        16384,
        16384
      ]
    },
    "gpus": [
      {
        "vendor": "Google Inc. (Apple)",
        "renderer": "ANGLE (Apple, ANGLE Metal Renderer: Apple M1, Unspecified Version)"
      },
      {
        "vendor": "Google Inc. (Apple)",
        "renderer": "ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)"
      },
      {
        "vendor": "Google Inc. (Apple)",
        "renderer": "ANGLE (Apple, ANGLE Metal Renderer: Apple M3, Unspecified Version)"
      }
    ]
  },
  "linux": {
    "params": {
      "MAX_TEXTURE_SIZE": 16384,
      "MAX_CUBE_MAP_TEXTURE_SIZE": 16384,
      "MAX_RENDERBUFFER_SIZE": 16384,
      "MAX_VIEWPORT_DIMS": [
        16384,
        16384
      ]
    },
    "gpus": [
      {
        "vendor": "Google Inc. (Intel)",
        "renderer": "ANGLE (Intel, Mesa Intel(R) UHD Graphics 620 (KBL GT2), OpenGL 4.6)",
        "adapter": {
          "vendor": "intel",
          "architecture": "gen-9"
        }
      },
      {
        "vendor": "Google Inc. (Intel)",
        "renderer": "ANGLE (Intel, Mesa Intel(R) Xe Graphics (TGL GT2), OpenGL 4.6)",
        "adapter": {
          "vendor": "intel",
          "architecture": "gen-12lp"
        }
      }
    ]
  }
}
"""
)
