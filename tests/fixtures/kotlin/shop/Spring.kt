package com.shop.api

import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.PostMapping
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RequestMethod
import org.springframework.web.bind.annotation.RestController

@RestController
@RequestMapping("/api")
class OrderController {
    @GetMapping("/orders/{id}")
    fun get(id: Int): String = "x"

    @PostMapping(value = ["/orders", "/purchases"])
    fun create(): String = "y"

    @RequestMapping(path = ["/ping"], method = [RequestMethod.GET])
    fun ping(): String = "pong"

    @GetMapping(PATH)
    fun computed(): String = "z"

    fun plain(): String = "n"
}
