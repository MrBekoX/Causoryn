package com.shop.inherit

import com.shop.decl.Shape

interface Marker

interface Named : Marker

open class Base

class Derived : Base(), Named, Comparable<Derived>

class Child(val shape: Shape) : Shape(1), Marker by shape

object Registry : Base()
