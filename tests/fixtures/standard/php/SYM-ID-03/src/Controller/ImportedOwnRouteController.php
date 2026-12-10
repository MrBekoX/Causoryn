<?php

namespace App\Controller;

use App\Attribute\Route;
use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\HttpFoundation\Response;

final class ImportedOwnRouteController extends AbstractController
{
    #[Route('/own')]
    public function a(): Response
    {
        return new Response('a');
    }
}
