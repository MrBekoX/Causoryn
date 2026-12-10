<?php

namespace Tests;

use PHPUnit\Framework\TestCase;

if (! extension_loaded('xyz_not_loaded')) {
    return;
}

trait Shared
{
    public function testFromTrait(): void {}
}

class WithTraitTest extends TestCase
{
    use Shared;
}
