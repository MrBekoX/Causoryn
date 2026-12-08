<?php

namespace App\Controller;

use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Routing\Attribute\Route;

final class ConstPathController extends AbstractController
{
    private const PATH = '/from-const';

    #[Route(self::PATH, methods: ['GET'])]
    public function a(): Response
    {
        return new Response('a');
    }

    #[Route(path: Paths::OTHER)]
    public function b(): Response
    {
        return new Response('b');
    }
}
