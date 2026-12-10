<?php

use App\Http\Controllers\CController;
use Illuminate\Support\Facades\Route;

Route::get('/reports', [CController::class, 'index']);
