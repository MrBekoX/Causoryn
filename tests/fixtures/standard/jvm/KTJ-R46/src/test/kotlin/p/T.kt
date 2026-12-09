package p

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlin.test.assertNotNull
import kotlin.test.assertFailsWith
import kotlin.test.BeforeTest

class T {
    constructor(x: Int)

    @Test
    fun t() {
        Sut.work()
    }
}
