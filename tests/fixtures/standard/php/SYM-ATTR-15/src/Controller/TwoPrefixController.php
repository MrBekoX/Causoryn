<?php

namespace App\Controller;

use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Routing\Attribute\Route;

#[Route('/first')]
#[Route('/second')]
final class TwoPrefixController extends AbstractController
{
    #[Route('/a')]
    public function a(): Response
    {
        return new Response('a');
    }
}
