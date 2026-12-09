<?php

namespace Tests;

use PHPUnit\Framework\TestCase;

abstract class BaseCase extends TestCase
{
    public function testShared(): void {}
}

if (! extension_loaded('xyz_not_loaded')) {
    return;
}

class ReturnChildTest extends BaseCase {}
