package p

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlin.test.assertNotNull
import kotlin.test.assertFailsWith
import kotlin.test.BeforeTest

class T {
    init {
        Sut.work()
    }

    companion object {
        const val NAME = "x"
    }

    @Test
    fun t() {
        Sut.work()
    }
}
