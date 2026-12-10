<?php

namespace App\Controller;

use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\HttpFoundation\Response;

final class OwnRouteController extends AbstractController
{
    #[Route('/own')]
    public function a(): Response
    {
        return new Response('a');
    }
}
