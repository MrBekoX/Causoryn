import importlib

plugin = importlib.import_module("plugin_a")
other = __import__("plugin_b")
