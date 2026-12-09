# -*- coding: utf-8 -*-
"""Small AST helpers shared by the call, heritage and decorator rules."""

from __future__ import annotations

import ast
from typing import List, Optional

__all__ = ["dotted_chain"]


def dotted_chain(node: ast.AST) -> Optional[List[str]]:
    """Reduces an Attribute/Name chain to a root-to-leaf list of names, or None."""
    parts: List[str] = []
    current: ast.AST = node
    while isinstance(current, ast.Attribute):
        parts.append(current.attr)
        current = current.value
    if not isinstance(current, ast.Name):
        return None
    parts.append(current.id)
    parts.reverse()
    return parts
