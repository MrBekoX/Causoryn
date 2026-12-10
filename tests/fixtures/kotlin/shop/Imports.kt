package com.shop.app

import com.shop.decl.Order
import com.shop.decl.Point as P
import com.shop.decl.*
import com.shop.missing.Ghost
import com.shop.decl.Ghostly
import java.util.UUID

class Importer {
    fun run(): Int {
        val p = Point(1, 2)
        return p.x
    }
}
