<?php

namespace App\Controller;

use Symfony\Component\Routing\Attribute\Route;

#[Route('/deep')]
final class DeepChild extends Middle
{
}
