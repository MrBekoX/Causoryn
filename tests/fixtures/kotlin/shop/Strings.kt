package com.shop.strings

class Strings {
    // fun commented() { call() }
    /* class Commented { fun nope() {} } */
    val raw = """
        fun inString() {
            outsider()
        }
        @Test
        @GetMapping("/fake")
    """.trimIndent()
    val plain = "fun other() { another() } class Fake"

    fun real() {
        val message = "calls helper() and $name"
        helper()
    }

    fun helper() {
    }
}
