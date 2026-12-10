package com.shop.lambdas

class Lambdas {
    fun labelled(items: List<Int>) {
        items.forEach lbl@{
            if (it > 1) {
                return@lbl
            }
            helper()
        }
        run outer@{
            helper()
        }
    }

    fun helper() {
    }

    fun whens(a: Int, flag: Boolean): Int {
        val r = when (a) {
            1, 2 -> 10
            3 -> 20
            else -> 0
        }
        when {
            a > 1 && flag -> helper()
            a == 0 || !flag -> helper()
            else -> helper()
        }
        return r
    }
}
