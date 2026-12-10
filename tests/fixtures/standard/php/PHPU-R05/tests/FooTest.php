<?php

namespace Tests;

use PHPUnit\Framework\TestCase;

if (! extension_loaded('xyz_not_loaded')) {
    return;
}

class FooTest extends TestCase
{
    public function testA(): void {}
}
