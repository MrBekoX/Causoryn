package p

import other.*

annotation class Slow

annotation class Fast

@Slow
@Fast
internal fun stamp() {
    println()
}

fun tick() = stamp()
