<?php

namespace App\Controller;

use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Routing\Attribute\Route;

final class UnicodeController extends AbstractController
{
    #[Route('/a', methods: ['getß'])]
    public function a(): Response
    {
        return new Response('a');
    }
}
