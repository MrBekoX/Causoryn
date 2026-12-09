<?php

namespace Tests;

use PHPUnit\Framework\TestCase;

if (extension_loaded('xyz_not_loaded')) {
class GuardedTest extends TestCase
{
    public function testA(): void {}
}
}
