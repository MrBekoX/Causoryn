<?php

namespace Tests;

use PHPUnit\Framework\TestCase;

abstract class GuardedBase extends TestCase
{
    public function testShared(): void {}
}

if (extension_loaded('json')) {
    class GuardedChildTest extends GuardedBase {}
}
