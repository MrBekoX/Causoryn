<?php

namespace Tests;

use PHPUnit\Framework\TestCase;

abstract class OwnBase extends TestCase
{
    public function testShared(): void {}
}

class OwnChildTest extends OwnBase {}
