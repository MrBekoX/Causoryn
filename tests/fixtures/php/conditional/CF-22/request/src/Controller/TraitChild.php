<?php

namespace App\Controller;

use Symfony\Component\Routing\Attribute\Route;

#[Route('/trait')]
final class TraitChild
{
    use GuardedTrait;
}
