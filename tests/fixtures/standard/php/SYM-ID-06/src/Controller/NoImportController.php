<?php

namespace App\Controller;

use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\HttpFoundation\Response;

final class NoImportController extends AbstractController
{
    #[Route('/noimport')]
    public function a(): Response
    {
        return new Response('a');
    }
}
