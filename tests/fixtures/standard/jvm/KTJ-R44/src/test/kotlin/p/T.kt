package p

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlin.test.assertNotNull
import kotlin.test.assertFailsWith
import kotlin.test.BeforeTest

class T @JvmOverloads constructor(val a: Int = 1, val b: Int = 2) {
    @Test
    fun t() {
        Sut.work()
    }
}
