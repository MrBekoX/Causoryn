package com.shop.cx

interface Contract {
    fun nothing(): Int

    fun withBody(): Int {
        return 1
    }
}

abstract class Base {
    abstract fun missing(): Int

    fun straight(): Int = 1

    fun ifs(a: Int): Int {
        if (a > 1) {
            return 1
        } else if (a > 0) {
            return 2
        } else {
            return 3
        }
    }

    fun whens(a: Int): Int {
        return when (a) {
            1 -> 1
            2, 3 -> 2
            else -> 0
        }
    }

    fun whenNoSubject(a: Int): Int {
        return when {
            a > 5 -> 1
            else -> 0
        }
    }

    fun loops(items: List<Int>): Int {
        var total = 0
        for (item in items) {
            total += item
        }
        while (total > 10) {
            total -= 1
        }
        do {
            total += 1
        } while (total < 0)
        return total
    }

    fun tries(): Int {
        try {
            return 1
        } catch (e: Exception) {
            return 2
        } finally {
            println()
        }
    }

    fun logic(a: Boolean, b: Boolean, c: Boolean): Boolean {
        return a && b || c
    }

    fun notCounted(a: Int?, b: Int?): Int {
        val x = a ?: 1
        val y = b?.plus(1)
        val z = a!!
        return x
    }

    fun lambdas(items: List<Int>) {
        items.forEach {
            if (it > 1) {
                println()
            }
        }
    }
}
